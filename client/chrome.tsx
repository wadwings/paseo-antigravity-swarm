import { useEffect, useState } from "react";
import { settingsRpc } from "@getpaseo/plugin";
import type {
  PluginButton,
  PluginButtonMenuEntry,
  PluginButtonRegistration,
  PluginClientContext,
  PluginPanelLocation,
  PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import { WorkspaceRowBadge, type WorkspaceRowBadgeTone } from "@getpaseo/plugin/client/ui";
import {
  swarmStatusBatchRpc,
  type SwarmSnapshot,
  type SwarmStatusSummary,
} from "../shared/contracts";
import {
  DEFAULT_SWARM_SETTINGS,
  SWARM_SETTINGS,
  SWARM_SETTINGS_SCHEMA,
  type SwarmSettings,
} from "../shared/settings";

export const SWARM_PANEL_ID = "swarm-board";
export type SwarmTabKey = "overview" | "board" | "members" | "graph" | "raw";

const ANTIGRAVITY_PROVIDERS = new Set(["antigravity", "antigravity-plus"]);
const STATUS_POLL_INTERVAL_MS = 4000;

export function isAntigravityProvider(provider: string | null | undefined): boolean {
  return typeof provider === "string" && ANTIGRAVITY_PROVIDERS.has(provider);
}

// ---------------------------------------------------------------------------
// Cached plugin settings (keeps chrome, settings screen, and panels in sync)
// ---------------------------------------------------------------------------

type SettingsListener = (settings: SwarmSettings) => void;

let cachedSettings: SwarmSettings = { ...DEFAULT_SWARM_SETTINGS };
const settingsListeners = new Set<SettingsListener>();

export function getCachedSwarmSettings(): SwarmSettings {
  return cachedSettings;
}

export function updateCachedSwarmSettings(patch: Partial<SwarmSettings>): void {
  const next: SwarmSettings = {
    defaultPanelLocation: patch.defaultPanelLocation ?? cachedSettings.defaultPanelLocation,
    showHeaderButton: patch.showHeaderButton ?? cachedSettings.showHeaderButton,
    showComposerPill: patch.showComposerPill ?? cachedSettings.showComposerPill,
    showWorkspaceBadge: patch.showWorkspaceBadge ?? cachedSettings.showWorkspaceBadge,
    showGraphTab: patch.showGraphTab ?? cachedSettings.showGraphTab,
    showRawTab: patch.showRawTab ?? cachedSettings.showRawTab,
    pollIntervalMs: patch.pollIntervalMs ?? cachedSettings.pollIntervalMs,
  };
  if (
    next.defaultPanelLocation === cachedSettings.defaultPanelLocation &&
    next.showHeaderButton === cachedSettings.showHeaderButton &&
    next.showComposerPill === cachedSettings.showComposerPill &&
    next.showWorkspaceBadge === cachedSettings.showWorkspaceBadge &&
    next.showGraphTab === cachedSettings.showGraphTab &&
    next.showRawTab === cachedSettings.showRawTab &&
    next.pollIntervalMs === cachedSettings.pollIntervalMs
  ) {
    return;
  }
  cachedSettings = next;
  for (const listener of settingsListeners) {
    listener(cachedSettings);
  }
}

export function subscribeSwarmSettings(listener: SettingsListener): () => void {
  settingsListeners.add(listener);
  return () => {
    settingsListeners.delete(listener);
  };
}

export function loadSwarmSettingsAtStartup(client: PluginClientContext): () => void {
  let cancelled = false;
  const rpc = settingsRpc(SWARM_SETTINGS.id);
  void client
    .rpc(rpc.read, {})
    .then((result) => {
      if (cancelled || result.status !== "ready") return;
      const parsed = SWARM_SETTINGS_SCHEMA.safeParse(result.values);
      if (parsed.success) {
        updateCachedSwarmSettings(parsed.data);
      }
    })
    .catch(() => {
      // Defaults apply until SettingsScreen mounts or host responds.
    });

  return () => {
    cancelled = true;
  };
}

// ---------------------------------------------------------------------------
// One-shot tab hint (e.g. `/swarm-board graph`)
// ---------------------------------------------------------------------------

const pendingTabByAgent = new Map<string, SwarmTabKey>();
const pendingTabListeners = new Set<(agentId: string, tab: SwarmTabKey) => void>();

export function setPendingSwarmTab(agentId: string, tab: SwarmTabKey): void {
  pendingTabByAgent.set(agentId, tab);
  for (const listener of pendingTabListeners) {
    listener(agentId, tab);
  }
}

export function consumePendingSwarmTab(agentId: string): SwarmTabKey | null {
  const tab = pendingTabByAgent.get(agentId) ?? null;
  if (tab !== null) {
    pendingTabByAgent.delete(agentId);
  }
  return tab;
}

export function subscribePendingSwarmTab(
  listener: (agentId: string, tab: SwarmTabKey) => void,
): () => void {
  pendingTabListeners.add(listener);
  return () => {
    pendingTabListeners.delete(listener);
  };
}

export function parseSwarmTabArg(raw: string): SwarmTabKey | null {
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === "overview" ||
    normalized === "board" ||
    normalized === "members" ||
    normalized === "graph" ||
    normalized === "raw"
  ) {
    return normalized;
  }
  if (normalized === "feed" || normalized === "messages") return "board";
  if (normalized === "roster" || normalized === "workers") return "members";
  if (normalized === "replay") return "graph";
  return null;
}

// ---------------------------------------------------------------------------
// Shared Swarm status store + Chrome Controller
// ---------------------------------------------------------------------------

interface TrackedAgent {
  id: string;
  workspaceId: string;
  provider: string;
  title: string | null;
}

export interface WorkspaceSwarmAggregate {
  workspaceId: string;
  swarmCount: number;
  activeCount: number;
  waitingCount: number;
  killedCount: number;
  attentionCount: number;
  primaryAgentId: string;
  primaryTitle: string;
  agents: Array<{
    agentId: string;
    agentTitle: string | null;
    summary: SwarmStatusSummary;
  }>;
}

type StatusListener = () => void;

const trackedAgents = new Map<string, TrackedAgent>();
const statusByAgentId = new Map<string, SwarmStatusSummary>();
const statusListeners = new Set<StatusListener>();
let activeReconcileHook: (() => void) | null = null;

function notifyStatusListeners(): void {
  for (const listener of statusListeners) {
    listener();
  }
}

export function subscribeSwarmStatus(listener: StatusListener): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

export function getWorkspaceSwarmAggregate(workspaceId: string): WorkspaceSwarmAggregate | null {
  const agents: WorkspaceSwarmAggregate["agents"] = [];
  for (const agent of trackedAgents.values()) {
    if (agent.workspaceId !== workspaceId) continue;
    const summary = statusByAgentId.get(agent.id);
    if (!summary?.hasSwarm) continue;
    agents.push({
      agentId: agent.id,
      agentTitle: agent.title,
      summary,
    });
  }
  if (agents.length === 0) return null;

  agents.sort((a, b) => {
    if (b.summary.attentionCount !== a.summary.attentionCount) {
      return b.summary.attentionCount - a.summary.attentionCount;
    }
    if (b.summary.activeCount !== a.summary.activeCount) {
      return b.summary.activeCount - a.summary.activeCount;
    }
    return b.summary.head - a.summary.head;
  });

  // Deduplicate counts when multiple agents belong to the same swarm by using
  // the primary agent if titles+heads match, otherwise aggregate conservatively.
  const primary = agents[0];
  let activeCount = 0;
  let waitingCount = 0;
  let killedCount = 0;
  let attentionCount = 0;
  const seenSwarmKeys = new Set<string>();
  for (const item of agents) {
    const dedupKey = `${item.summary.title}\0${item.summary.head}\0${item.summary.activeCount}\0${item.summary.waitingCount}`;
    if (seenSwarmKeys.has(dedupKey)) continue;
    seenSwarmKeys.add(dedupKey);
    activeCount += item.summary.activeCount;
    waitingCount += item.summary.waitingCount;
    killedCount += item.summary.killedCount;
    attentionCount += item.summary.attentionCount;
  }

  return {
    workspaceId,
    swarmCount: seenSwarmKeys.size,
    activeCount,
    waitingCount,
    killedCount,
    attentionCount,
    primaryAgentId: primary.agentId,
    primaryTitle: primary.summary.title,
    agents,
  };
}

function summaryEquals(a: SwarmStatusSummary | undefined, b: SwarmStatusSummary): boolean {
  if (!a) return false;
  return (
    a.hasSwarm === b.hasSwarm &&
    a.title === b.title &&
    a.activeCount === b.activeCount &&
    a.waitingCount === b.waitingCount &&
    a.killedCount === b.killedCount &&
    a.attentionCount === b.attentionCount &&
    a.head === b.head &&
    a.member === b.member
  );
}

function extractViewAttentionCount(snapshot: SwarmSnapshot): number {
  const raw = snapshot.view?.json?.attention;
  return Array.isArray(raw) ? raw.length : 0;
}

export function updateAgentSwarmStatusFromSnapshot(
  agentId: string,
  workspaceId: string,
  snapshot: SwarmSnapshot,
): void {
  if (!trackedAgents.has(agentId)) {
    if (!snapshot.hasSwarm || !workspaceId || !activeReconcileHook) {
      return;
    }
    trackedAgents.set(agentId, {
      id: agentId,
      workspaceId,
      provider: "antigravity",
      title: snapshot.title || null,
    });
  }
  const next: SwarmStatusSummary = {
    hasSwarm: snapshot.hasSwarm,
    title: snapshot.title,
    activeCount: snapshot.activeCount,
    waitingCount: snapshot.waitingCount,
    killedCount: snapshot.killedCount,
    attentionCount: snapshot.systemAttention.length + extractViewAttentionCount(snapshot),
    head: snapshot.head,
    member: snapshot.member,
  };
  if (summaryEquals(statusByAgentId.get(agentId), next)) {
    return;
  }
  statusByAgentId.set(agentId, next);
  activeReconcileHook?.();
  notifyStatusListeners();
}

export function openSwarmPanel(
  client: PluginClientContext,
  options: {
    workspaceId: string;
    agentId: string;
    location?: PluginPanelLocation;
  },
): void {
  const location = options.location ?? getCachedSwarmSettings().defaultPanelLocation;
  try {
    client.openPanel(SWARM_PANEL_ID, {
      workspaceId: options.workspaceId,
      agentId: options.agentId,
      location,
    });
  } catch {
    // Host may have closed the workspace concurrently.
  }
}

function formatSwarmRatio(activeCount: number, waitingCount: number): string {
  const liveTotal = activeCount + waitingCount;
  if (liveTotal <= 0) return "";
  return `${activeCount}/${liveTotal}`;
}

function buildHeaderButtonSpec(
  client: PluginClientContext,
  aggregate: WorkspaceSwarmAggregate,
): { signature: string; button: PluginButton<string> } {
  const ratio = formatSwarmRatio(aggregate.activeCount, aggregate.waitingCount);
  const hasAttention = aggregate.attentionCount > 0;
  const icon = hasAttention ? "AlertTriangle" : "Network";
  const label = hasAttention
    ? ratio
      ? `Swarm · ${ratio} · ${aggregate.attentionCount}!`
      : `Swarm · ${aggregate.attentionCount}!`
    : ratio
      ? `Swarm · ${ratio}`
      : "Swarm";

  const title = aggregate.primaryTitle
    ? `Swarm: ${aggregate.primaryTitle}`
    : "Open Antigravity Swarm Board";

  if (aggregate.agents.length <= 1) {
    const agentId = aggregate.primaryAgentId;
    const workspaceId = aggregate.workspaceId;
    const signature = `action|${icon}|${label}|${title}|${agentId}`;
    return {
      signature,
      button: {
        title,
        label,
        icon,
        behavior: {
          kind: "action",
          onPress: () => {
            openSwarmPanel(client, { workspaceId, agentId });
          },
        },
      },
    };
  }

  const items: PluginButtonMenuEntry<string>[] = aggregate.agents.map((item) => {
    const itemRatio = formatSwarmRatio(item.summary.activeCount, item.summary.waitingCount);
    const name = item.summary.title || item.agentTitle || item.agentId.slice(0, 8);
    const suffix =
      item.summary.attentionCount > 0
        ? `${itemRatio ? `${itemRatio} · ` : ""}${item.summary.attentionCount} alert`
        : itemRatio || `${item.summary.head} posts`;
    return {
      kind: "item",
      id: `swarm-agent-${item.agentId}`,
      title: `${name} (${suffix})`,
      icon: item.summary.attentionCount > 0 ? "AlertTriangle" : "Network",
      behavior: {
        kind: "action",
        onPress: () => {
          openSwarmPanel(client, {
            workspaceId: aggregate.workspaceId,
            agentId: item.agentId,
          });
        },
      },
    };
  });

  const itemSig = aggregate.agents
    .map(
      (i) =>
        `${i.agentId}:${i.summary.title}:${i.summary.activeCount}/${i.summary.waitingCount}:${i.summary.attentionCount}`,
    )
    .join(",");
  const signature = `menu|${icon}|${label}|${title}|${itemSig}`;
  return {
    signature,
    button: {
      title,
      label,
      icon,
      behavior: {
        kind: "menu",
        items,
      },
    },
  };
}

function buildComposerPillSpec(
  client: PluginClientContext,
  agent: TrackedAgent,
  summary: SwarmStatusSummary,
): { signature: string; button: PluginButton<string> } {
  const ratio = formatSwarmRatio(summary.activeCount, summary.waitingCount);
  const hasAttention = summary.attentionCount > 0;
  const icon = hasAttention ? "AlertTriangle" : "Network";
  const label = hasAttention
    ? ratio
      ? `Swarm · ${ratio} · ${summary.attentionCount}!`
      : `Swarm · ${summary.attentionCount}!`
    : ratio
      ? `Swarm · ${ratio}`
      : "Swarm";
  const title = summary.title ? `Swarm: ${summary.title}` : "Open Swarm Board";
  const signature = `pill|${icon}|${label}|${title}|${agent.workspaceId}|${agent.id}`;
  return {
    signature,
    button: {
      title,
      label,
      icon,
      behavior: {
        kind: "action",
        onPress: () => {
          openSwarmPanel(client, {
            workspaceId: agent.workspaceId,
            agentId: agent.id,
          });
        },
      },
    },
  };
}

interface ManagedButton {
  registration: PluginButtonRegistration<string>;
  signature: string;
}

export function startSwarmChromeController(client: PluginClientContext): () => void {
  let disposed = false;
  const lifetime = new AbortController();
  const headerButtons = new Map<string, ManagedButton>();
  const composerPills = new Map<string, ManagedButton>();

  let releaseAgentSub: (() => void) | null = null;
  let agentSubEstablished = false;
  let agentSubConnecting = false;
  let pollInFlight = false;
  let pollQueued = false;

  const reconcileChrome = () => {
    if (disposed) return;
    const settings = getCachedSwarmSettings();

    // 1. Reconcile workspace header buttons
    const desiredWorkspaces = new Map<string, WorkspaceSwarmAggregate>();
    if (settings.showHeaderButton) {
      const workspaceIds = new Set<string>();
      for (const agent of trackedAgents.values()) {
        workspaceIds.add(agent.workspaceId);
      }
      for (const workspaceId of workspaceIds) {
        const agg = getWorkspaceSwarmAggregate(workspaceId);
        if (agg) {
          desiredWorkspaces.set(workspaceId, agg);
        }
      }
    }

    for (const [workspaceId, managed] of headerButtons.entries()) {
      if (!desiredWorkspaces.has(workspaceId)) {
        managed.registration.remove();
        headerButtons.delete(workspaceId);
      }
    }

    for (const [workspaceId, aggregate] of desiredWorkspaces.entries()) {
      const spec = buildHeaderButtonSpec(client, aggregate);
      const existing = headerButtons.get(workspaceId);
      if (!existing) {
        try {
          const registration = client.addHeaderButton({
            id: `swarm-header-${workspaceId}`,
            workspaceId,
            button: spec.button,
          });
          headerButtons.set(workspaceId, { registration, signature: spec.signature });
        } catch {
          // Ignore if workspace disappeared mid-reconcile.
        }
      } else if (existing.signature !== spec.signature) {
        existing.registration.update(spec.button);
        existing.signature = spec.signature;
      }
    }

    // 2. Reconcile agent composer pills
    const desiredPills = new Map<string, { agent: TrackedAgent; summary: SwarmStatusSummary }>();
    if (settings.showComposerPill) {
      for (const agent of trackedAgents.values()) {
        const summary = statusByAgentId.get(agent.id);
        if (summary?.hasSwarm) {
          desiredPills.set(agent.id, { agent, summary });
        }
      }
    }

    for (const [agentId, managed] of composerPills.entries()) {
      if (!desiredPills.has(agentId)) {
        managed.registration.remove();
        composerPills.delete(agentId);
      }
    }

    for (const [agentId, { agent, summary }] of desiredPills.entries()) {
      const spec = buildComposerPillSpec(client, agent, summary);
      const existing = composerPills.get(agentId);
      if (!existing) {
        try {
          const registration = client.addComposerPill({
            id: `swarm-pill-${agentId}`,
            workspaceId: agent.workspaceId,
            agentId,
            button: spec.button,
          });
          composerPills.set(agentId, { registration, signature: spec.signature });
        } catch {
          // Ignore if agent disappeared mid-reconcile.
        }
      } else if (existing.signature !== spec.signature) {
        existing.registration.update(spec.button);
        existing.signature = spec.signature;
      }
    }
  };

  activeReconcileHook = reconcileChrome;

  const pollStatuses = async () => {
    if (disposed) return;
    if (pollInFlight) {
      pollQueued = true;
      return;
    }

    const agentIds = Array.from(trackedAgents.keys());
    if (agentIds.length === 0) {
      if (statusByAgentId.size > 0) {
        statusByAgentId.clear();
        reconcileChrome();
        notifyStatusListeners();
      }
      return;
    }

    pollInFlight = true;
    try {
      const response = await client.rpc(swarmStatusBatchRpc, { agentIds });
      if (disposed) return;

      let changed = false;
      const activeSet = new Set(trackedAgents.keys());
      for (const existingId of Array.from(statusByAgentId.keys())) {
        if (!activeSet.has(existingId)) {
          statusByAgentId.delete(existingId);
          changed = true;
        }
      }

      for (const agentId of agentIds) {
        if (!trackedAgents.has(agentId)) continue;
        const summary = response.byAgentId[agentId];
        if (!summary) {
          if (statusByAgentId.has(agentId)) {
            statusByAgentId.delete(agentId);
            changed = true;
          }
          continue;
        }
        if (!summaryEquals(statusByAgentId.get(agentId), summary)) {
          statusByAgentId.set(agentId, summary);
          changed = true;
        }
      }

      if (changed) {
        reconcileChrome();
        notifyStatusListeners();
      }
    } catch {
      // Transient host/RPC disconnect: keep last known status until next poll.
    } finally {
      pollInFlight = false;
      if (pollQueued && !disposed) {
        pollQueued = false;
        void pollStatuses();
      }
    }
  };

  const upsertAgent = (agent: {
    id: string;
    workspaceId?: string;
    provider: string;
    status: string;
    title: string | null;
    archivedAt?: string | null;
    background?: boolean;
  }): boolean => {
    const eligible =
      !agent.archivedAt &&
      !agent.background &&
      agent.status !== "closed" &&
      Boolean(agent.workspaceId) &&
      isAntigravityProvider(agent.provider);

    if (!eligible || !agent.workspaceId) {
      const removedAgent = trackedAgents.delete(agent.id);
      const removedStatus = statusByAgentId.delete(agent.id);
      return removedAgent || removedStatus;
    }

    const prev = trackedAgents.get(agent.id);
    const changed =
      !prev ||
      prev.workspaceId !== agent.workspaceId ||
      prev.provider !== agent.provider ||
      prev.title !== agent.title;
    trackedAgents.set(agent.id, {
      id: agent.id,
      workspaceId: agent.workspaceId,
      provider: agent.provider,
      title: agent.title,
    });
    return changed;
  };

  const replaceAgents = (
    entries: ReadonlyArray<{
      agent: {
        id: string;
        workspaceId?: string;
        provider: string;
        status: string;
        title: string | null;
        archivedAt?: string | null;
        background?: boolean;
      };
    }>,
  ) => {
    const nextIds = new Set<string>();
    for (const entry of entries) {
      const a = entry.agent;
      if (
        !a.archivedAt &&
        !a.background &&
        a.status !== "closed" &&
        a.workspaceId &&
        isAntigravityProvider(a.provider)
      ) {
        nextIds.add(a.id);
        trackedAgents.set(a.id, {
          id: a.id,
          workspaceId: a.workspaceId,
          provider: a.provider,
          title: a.title,
        });
      }
    }
    for (const id of Array.from(trackedAgents.keys())) {
      if (!nextIds.has(id)) {
        trackedAgents.delete(id);
        statusByAgentId.delete(id);
      }
    }
    reconcileChrome();
    notifyStatusListeners();
    void pollStatuses();
  };

  const ensureAgentSubscription = () => {
    if (disposed || agentSubEstablished || agentSubConnecting) return;
    agentSubConnecting = true;
    void client.paseo.agents
      .list({ subscribe: {}, signal: lifetime.signal })
      .then(({ entries, subscription }) => {
        agentSubConnecting = false;
        if (disposed || lifetime.signal.aborted) {
          void subscription.release();
          return;
        }
        agentSubEstablished = true;
        replaceAgents(entries);
        let unsubscribeObserver: (() => void) | null = null;
        unsubscribeObserver = subscription.subscribe({
          snapshot: ({ entries: snapshotEntries }) => {
            if (disposed) return;
            replaceAgents(snapshotEntries);
          },
          update: (message) => {
            if (disposed || message.type !== "agent_update") return;
            const payload = message.payload;
            if (payload.kind === "remove") {
              const hadAgent = trackedAgents.delete(payload.agentId);
              const hadStatus = statusByAgentId.delete(payload.agentId);
              if (hadAgent || hadStatus) {
                reconcileChrome();
                notifyStatusListeners();
              }
            } else if (payload.kind === "upsert") {
              const changed = upsertAgent(payload.agent);
              if (changed) {
                reconcileChrome();
                notifyStatusListeners();
                void pollStatuses();
              }
            }
          },
          error: () => {
            if (disposed) return;
            unsubscribeObserver?.();
            unsubscribeObserver = null;
            void subscription.release().catch(() => {});
            agentSubEstablished = false;
            releaseAgentSub = null;
          },
        });
        releaseAgentSub = () => {
          unsubscribeObserver?.();
          unsubscribeObserver = null;
          void subscription.release().catch(() => {});
        };
      })
      .catch(() => {
        agentSubConnecting = false;
        // Host may still be connecting; the poll timer will retry cleanly.
      });
  };

  ensureAgentSubscription();

  const stopSettingsSub = subscribeSwarmSettings(() => {
    reconcileChrome();
    notifyStatusListeners();
  });

  const pollTimer = setInterval(() => {
    if (!agentSubEstablished) {
      ensureAgentSubscription();
    }
    void pollStatuses();
  }, STATUS_POLL_INTERVAL_MS);

  return () => {
    disposed = true;
    if (activeReconcileHook === reconcileChrome) {
      activeReconcileHook = null;
    }
    clearInterval(pollTimer);
    stopSettingsSub();
    lifetime.abort();
    releaseAgentSub?.();
    releaseAgentSub = null;
    for (const managed of headerButtons.values()) {
      managed.registration.remove();
    }
    headerButtons.clear();
    for (const managed of composerPills.values()) {
      managed.registration.remove();
    }
    composerPills.clear();
    trackedAgents.clear();
    statusByAgentId.clear();
    notifyStatusListeners();
  };
}

// ---------------------------------------------------------------------------
// Sidebar Workspace Row Badge
// ---------------------------------------------------------------------------

export function SwarmWorkspaceRowBadge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
  const [showBadge, setShowBadge] = useState(
    () => getCachedSwarmSettings().showWorkspaceBadge,
  );
  const [aggregate, setAggregate] = useState<WorkspaceSwarmAggregate | null>(() =>
    getWorkspaceSwarmAggregate(workspaceId),
  );

  useEffect(() => {
    setAggregate(getWorkspaceSwarmAggregate(workspaceId));
    const unsubStatus = subscribeSwarmStatus(() => {
      setAggregate(getWorkspaceSwarmAggregate(workspaceId));
    });
    const unsubSettings = subscribeSwarmSettings((next) => {
      setShowBadge(next.showWorkspaceBadge);
    });
    return () => {
      unsubStatus();
      unsubSettings();
    };
  }, [workspaceId]);

  if (!showBadge || !aggregate) {
    return null;
  }

  let tone: WorkspaceRowBadgeTone = "muted";
  let icon = "Network";
  let label = "Swarm";

  if (aggregate.attentionCount > 0) {
    tone = "warning";
    icon = "AlertTriangle";
    label =
      aggregate.activeCount > 0
        ? `Swarm · ${aggregate.activeCount} active · ${aggregate.attentionCount}!`
        : `Swarm · ${aggregate.attentionCount} alert${aggregate.attentionCount === 1 ? "" : "s"}`;
  } else if (aggregate.activeCount > 0) {
    tone = "success";
    label = `Swarm · ${aggregate.activeCount} active`;
  } else if (aggregate.waitingCount > 0) {
    tone = "info";
    label = `Swarm · ${aggregate.waitingCount} idle`;
  }

  return (
    <WorkspaceRowBadge
      icon={icon}
      label={label}
      tone={tone}
      accessibilityLabel={
        aggregate.primaryTitle ? `${aggregate.primaryTitle}: ${label}` : label
      }
    />
  );
}
