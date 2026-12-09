import type { PaseoApi } from "@getpaseo/client";
import type { PluginSettings, PluginSubscriptionContext } from "@getpaseo/plugin/server";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { dirname } from "node:path";
import {
  createEmptySwarmSnapshot,
  type SwarmMemberTranscriptEvent,
  type SwarmSnapshot,
} from "../shared/contracts";
import { parsePollIntervalMs, type SWARM_SETTINGS_SCHEMA } from "../shared/settings";
import {
  resolveAgentInfo,
  resolveSwarmByConversationId,
  transcriptPath,
} from "./agy-resolve";
import {
  buildSwarmSnapshot,
  readMemberRosterStatus,
  readMemberTranscript,
  statOf,
} from "./swarm-engine";

const FS_DEBOUNCE_MS = 120;
const DEFAULT_SWARM_POLL_MS = 2_000;
const DEFAULT_TRANSCRIPT_POLL_MS = 1_500;
const DEFAULT_SWARM_TAIL = 200;
const DEFAULT_TRANSCRIPT_TAIL = 100;

export interface WatchSwarmOptions {
  tail?: number;
  pollIntervalMs?: number;
}

export interface WatchMemberTranscriptOptions {
  tail?: number;
  pollIntervalMs?: number;
}

function attachSafeDirWatcher(
  targetDir: string,
  onChange: () => void,
  onFatalError: () => void,
): FSWatcher | null {
  try {
    if (!existsSync(targetDir)) return null;
    const watcher = watch(targetDir, { persistent: false }, () => {
      onChange();
    });
    watcher.on("error", () => {
      onFatalError();
    });
    return watcher;
  } catch {
    return null;
  }
}

function closeSafeWatcher(watcher: FSWatcher | null): void {
  if (!watcher) return;
  try {
    watcher.close();
  } catch {
    // Ignore close errors.
  }
}

/**
 * Watches a Paseo agent's Antigravity swarm (if any) and pushes deduplicated
 * `SwarmSnapshot` updates until `context.signal` aborts.
 *
 * Returns synchronously (`void`) so Paseo keeps the subscription open until abort.
 */
export function watchSwarm(
  paseo: PaseoApi,
  agentId: string,
  opts: WatchSwarmOptions,
  context: PluginSubscriptionContext<SwarmSnapshot>,
  settings?: PluginSettings<typeof SWARM_SETTINGS_SCHEMA>,
): void {
  if (context.signal.aborted) return;

  const explicitPollMs = opts.pollIntervalMs !== undefined;
  let currentPollMs = parsePollIntervalMs(opts.pollIntervalMs ?? DEFAULT_SWARM_POLL_MS);
  const tail = opts.tail ?? DEFAULT_SWARM_TAIL;

  let closed = false;
  let inFlight = false;
  let pendingRetick = false;
  let lastEtag: string | null = null;
  let watchedDir: string | null = null;
  let dirWatcher: FSWatcher | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let settingsUnsub: (() => void) | null = null;

  const stopWatcher = () => {
    closeSafeWatcher(dirWatcher);
    dirWatcher = null;
    watchedDir = null;
  };

  const scheduleDebouncedTick = () => {
    if (closed || context.signal.aborted) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void tick();
    }, FS_DEBOUNCE_MS);
  };

  const syncDirWatcher = (nextDir: string | null) => {
    if (closed || context.signal.aborted) {
      stopWatcher();
      return;
    }
    if (nextDir === watchedDir && (nextDir === null || dirWatcher !== null)) return;
    stopWatcher();
    if (!nextDir) return;
    watchedDir = nextDir;
    dirWatcher = attachSafeDirWatcher(nextDir, scheduleDebouncedTick, () => {
      closeSafeWatcher(dirWatcher);
      dirWatcher = null;
    });
  };

  const restartPollTimer = (ms: number) => {
    if (pollTimer) clearInterval(pollTimer);
    if (closed || context.signal.aborted) {
      pollTimer = null;
      return;
    }
    currentPollMs = ms;
    pollTimer = setInterval(() => {
      void tick();
    }, currentPollMs);
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    stopWatcher();
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (settingsUnsub) {
      try {
        settingsUnsub();
      } catch {
        // Ignore cleanup errors.
      }
      settingsUnsub = null;
    }
  };

  context.signal.addEventListener("abort", cleanup, { once: true });

  const pushIfChanged = async (snapshot: SwarmSnapshot) => {
    if (closed || context.signal.aborted) return;
    if (snapshot.etag === lastEtag) return;
    lastEtag = snapshot.etag;
    await context.push(snapshot);
  };

  const tick = async (): Promise<void> => {
    if (closed || context.signal.aborted) return;
    if (inFlight) {
      pendingRetick = true;
      return;
    }
    inFlight = true;
    try {
      const { conversationId, title: agentTitle } = await resolveAgentInfo(paseo, agentId);
      if (closed || context.signal.aborted) return;

      if (!conversationId) {
        syncDirWatcher(null);
        await pushIfChanged(createEmptySwarmSnapshot(null));
        return;
      }

      const resolved = resolveSwarmByConversationId(conversationId);
      if (!resolved) {
        syncDirWatcher(null);
        await pushIfChanged(createEmptySwarmSnapshot(conversationId));
        return;
      }

      syncDirWatcher(resolved.dir);
      const snapshot = buildSwarmSnapshot(resolved.appData, resolved.swarmId, {
        viewerConversationId: conversationId,
        viewerMember: resolved.member,
        tail,
        fallbackTitle: agentTitle,
      });
      await pushIfChanged(snapshot);
    } catch (error) {
      if (!closed && !context.signal.aborted) {
        console.warn(`[paseo-antigravity-swarm] watchSwarm(${agentId}) error:`, error);
      }
    } finally {
      inFlight = false;
      if (pendingRetick && !closed && !context.signal.aborted) {
        pendingRetick = false;
        void tick();
      }
    }
  };

  restartPollTimer(currentPollMs);

  if (!explicitPollMs && settings) {
    void settings
      .read()
      .then((state) => {
        if (closed || context.signal.aborted || state.status !== "ready") return;
        const nextMs = parsePollIntervalMs(state.values.pollIntervalMs);
        if (nextMs !== currentPollMs) restartPollTimer(nextMs);
      })
      .catch(() => {});

    settingsUnsub = settings.subscribe((state) => {
      if (closed || context.signal.aborted || state.status !== "ready") return;
      const nextMs = parsePollIntervalMs(state.values.pollIntervalMs);
      if (nextMs !== currentPollMs) restartPollTimer(nextMs);
    });
  }

  void tick();
}

/**
 * Watches a specific swarm member's `transcript.jsonl` and pushes structured
 * `TranscriptStep[]` snapshots whenever the transcript or member status changes.
 *
 * Returns synchronously (`void`) so Paseo keeps the subscription open until abort.
 */
export function watchMemberTranscript(
  paseo: PaseoApi,
  agentId: string,
  memberName: string,
  opts: WatchMemberTranscriptOptions,
  context: PluginSubscriptionContext<SwarmMemberTranscriptEvent>,
): void {
  if (context.signal.aborted) return;

  const tail = opts.tail ?? DEFAULT_TRANSCRIPT_TAIL;
  const pollMs = parsePollIntervalMs(opts.pollIntervalMs ?? DEFAULT_TRANSCRIPT_POLL_MS);

  let closed = false;
  let inFlight = false;
  let pendingRetick = false;
  let lastKey: string | null = null;
  let watchedLogsDir: string | null = null;
  let dirWatcher: FSWatcher | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  const stopWatcher = () => {
    closeSafeWatcher(dirWatcher);
    dirWatcher = null;
    watchedLogsDir = null;
  };

  const scheduleDebouncedTick = () => {
    if (closed || context.signal.aborted) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void tick();
    }, FS_DEBOUNCE_MS);
  };

  const syncLogsWatcher = (nextDir: string | null) => {
    if (closed || context.signal.aborted) {
      stopWatcher();
      return;
    }
    if (nextDir === watchedLogsDir && (nextDir === null || dirWatcher !== null)) return;
    stopWatcher();
    if (!nextDir) return;
    watchedLogsDir = nextDir;
    dirWatcher = attachSafeDirWatcher(nextDir, scheduleDebouncedTick, () => {
      closeSafeWatcher(dirWatcher);
      dirWatcher = null;
    });
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    stopWatcher();
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  context.signal.addEventListener("abort", cleanup, { once: true });

  const pushIfChanged = async (key: string, event: SwarmMemberTranscriptEvent) => {
    if (closed || context.signal.aborted) return;
    if (key === lastKey) return;
    lastKey = key;
    await context.push(event);
  };

  const tick = async (): Promise<void> => {
    if (closed || context.signal.aborted) return;
    if (inFlight) {
      pendingRetick = true;
      return;
    }
    inFlight = true;
    try {
      const { conversationId } = await resolveAgentInfo(paseo, agentId);
      if (closed || context.signal.aborted) return;

      if (!conversationId) {
        syncLogsWatcher(null);
        await pushIfChanged("err:no-conv", {
          memberName,
          conversationId: "",
          status: "unknown",
          totalSteps: 0,
          steps: [],
          error: "Agent is not an Antigravity conversation",
        });
        return;
      }

      const resolved = resolveSwarmByConversationId(conversationId);
      if (!resolved) {
        syncLogsWatcher(null);
        await pushIfChanged(`err:no-swarm:${conversationId}`, {
          memberName,
          conversationId: "",
          status: "unknown",
          totalSteps: 0,
          steps: [],
          error: "No active swarm found for this conversation",
        });
        return;
      }

      const entry = readMemberRosterStatus(resolved.appData, resolved.swarmId, memberName);
      if (!entry || !entry.conversationId) {
        syncLogsWatcher(null);
        await pushIfChanged(`err:no-member:${resolved.swarmId}:${memberName}`, {
          memberName,
          conversationId: "",
          status: "unknown",
          totalSteps: 0,
          steps: [],
          error: `Member "${memberName}" not found on swarm roster`,
        });
        return;
      }

      const trPath = transcriptPath(resolved.appData, entry.conversationId);
      syncLogsWatcher(trPath ? dirname(trPath) : null);

      const stat = trPath ? statOf(trPath) : { mtime: 0, size: -1, ino: 0 };
      const key = `${entry.conversationId}|${entry.status}|${stat.mtime}:${stat.size}:${stat.ino}|${tail}`;
      if (key === lastKey) return;

      const parsed = readMemberTranscript(resolved.appData, entry.conversationId, tail);
      await pushIfChanged(key, {
        memberName,
        conversationId: entry.conversationId,
        status: entry.status,
        totalSteps: parsed.totalSteps,
        steps: parsed.steps,
      });
    } catch (error) {
      if (!closed && !context.signal.aborted) {
        console.warn(
          `[paseo-antigravity-swarm] watchMemberTranscript(${agentId}, ${memberName}) error:`,
          error,
        );
      }
    } finally {
      inFlight = false;
      if (pendingRetick && !closed && !context.signal.aborted) {
        pendingRetick = false;
        void tick();
      }
    }
  };

  pollTimer = setInterval(() => {
    void tick();
  }, pollMs);

  void tick();
}
