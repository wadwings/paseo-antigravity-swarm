import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import type { PluginServerContext, PluginSubscriptionContext } from "@getpaseo/plugin/server";
import contributeServer from "../index.server";
import {
  SwarmFrameImageOutputSchema,
  SwarmMemberTranscriptEventSchema,
  SwarmMessagesPageOutputSchema,
  SwarmRawOutputSchema,
  SwarmSnapshotSchema,
  SwarmStatusBatchOutputSchema,
  type SwarmMemberTranscriptEvent,
  type SwarmSnapshot,
} from "../shared/contracts";
import { resetResolveCaches } from "../server/agy-resolve";
import { resetEngineCaches } from "../server/swarm-engine";
import { watchMemberTranscript, watchSwarm } from "../server/watchers";

async function waitFor(predicate: () => boolean, timeoutMs = 2500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("watchers & index.server integration", () => {
  let tmpRoot = "";
  let appData = "";
  let prevSidecarEnv: string | undefined;
  let prevAppDataEnv: string | undefined;

  const coordId = "99999999-9999-4999-8999-999999999999";
  const workerId = "88888888-8888-4888-8888-888888888888";
  const noSwarmId = "77777777-7777-4777-8777-777777777777";

  const makeMockPaseo = (agents: Record<string, Partial<PaseoAgent>>): PaseoApi =>
    ({
      agents: {
        ref: (id: string) => ({
          current: () => (agents[id] ?? null) as PaseoAgent | null,
          refresh: async () => (agents[id] ? { agent: agents[id] as PaseoAgent } : null),
        }),
      },
    }) as unknown as PaseoApi;

  before(() => {
    resetResolveCaches();
    resetEngineCaches();
    prevSidecarEnv = process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR;
    prevAppDataEnv = process.env.ANTIGRAVITY_APP_DATA_DIR;

    tmpRoot = mkdtempSync(join(tmpdir(), "paseo-swarm-watcher-test-"));
    appData = join(tmpRoot, "appData");
    mkdirSync(join(appData, "brain"), { recursive: true });
    process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR = appData;
    delete process.env.ANTIGRAVITY_APP_DATA_DIR;
  });

  after(() => {
    if (prevSidecarEnv === undefined) delete process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR = prevSidecarEnv;
    if (prevAppDataEnv === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppDataEnv;

    resetResolveCaches();
    resetEngineCaches();
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("watchSwarm pushes empty state for non-Antigravity agent, deduplicates, and cleans up on abort", async () => {
    const paseo = makeMockPaseo({
      "claude-1": { id: "claude-1", provider: "claude", title: "Claude" },
    });
    const events: SwarmSnapshot[] = [];
    const controller = new AbortController();
    const ctx: PluginSubscriptionContext<SwarmSnapshot> = {
      paseo,
      signal: controller.signal,
      push: async (ev) => {
        events.push(SwarmSnapshotSchema.parse(ev));
      },
    };

    watchSwarm(paseo, "claude-1", { pollIntervalMs: 500 }, ctx);
    await waitFor(() => events.length >= 1);
    assert.equal(events[0].hasSwarm, false);
    assert.equal(events[0].conversationId, null);

    // Wait >1 poll interval and verify etag dedup prevented redundant pushes
    await new Promise((r) => setTimeout(r, 650));
    assert.equal(events.length, 1);

    controller.abort();
  });

  it("watchSwarm detects newly created swarm and appended board posts, then stops cleanly on abort", async () => {
    const paseo = makeMockPaseo({
      "agy-live": {
        id: "agy-live",
        provider: "antigravity",
        title: "Live Agent",
        persistence: {
          provider: "antigravity",
          sessionId: `plugin:{"version":1,"data":{"sessionId":"${coordId}"}}`,
        } as PaseoAgent["persistence"],
      },
    });
    const events: SwarmSnapshot[] = [];
    const controller = new AbortController();
    const ctx: PluginSubscriptionContext<SwarmSnapshot> = {
      paseo,
      signal: controller.signal,
      push: async (ev) => {
        events.push(SwarmSnapshotSchema.parse(ev));
      },
    };

    watchSwarm(paseo, "agy-live", { pollIntervalMs: 500 }, ctx);
    await waitFor(() => events.length >= 1);
    assert.equal(events[0].hasSwarm, false);
    assert.equal(events[0].conversationId, coordId);

    // Start swarm dynamically while watching
    const sDir = join(appData, "brain", coordId, ".system_generated", "swarm");
    mkdirSync(sDir, { recursive: true });
    writeFileSync(
      join(sDir, "members.json"),
      JSON.stringify({
        title: "Dynamic Swarm",
        members: {
          coordinator: { conversation_id: coordId, role: "coordinator", killed: false },
          worker: { conversation_id: workerId, role: "worker", killed: false },
        },
      }),
    );
    writeFileSync(
      join(sDir, "board.jsonl"),
      `${JSON.stringify({ seq: 1, agent: "coordinator", text: "@worker start", time: "2026-12-09 16:10:00" })}\n`,
    );

    await waitFor(() => events.some((e) => e.hasSwarm && e.head === 1));
    const afterCreate = events[events.length - 1];
    assert.equal(afterCreate.title, "Dynamic Swarm");
    assert.equal(afterCreate.messages.length, 1);

    // Append new post and confirm watcher pushes update
    appendFileSync(
      join(sDir, "board.jsonl"),
      `${JSON.stringify({ seq: 2, agent: "worker", text: "@coordinator done", time: "2026-12-09 16:11:00" })}\n`,
    );
    await waitFor(() => events.some((e) => e.head === 2));

    // Abort and verify no further pushes happen on disk mutations
    controller.abort();
    const countAtAbort = events.length;
    appendFileSync(
      join(sDir, "board.jsonl"),
      `${JSON.stringify({ seq: 3, agent: "worker", text: "@coordinator after abort", time: "2026-12-09 16:12:00" })}\n`,
    );
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(events.length, countAtAbort);
  });

  it("watchMemberTranscript streams live worker transcript updates and stops on abort", async () => {
    const trDir = join(appData, "brain", workerId, ".system_generated", "logs");
    mkdirSync(trDir, { recursive: true });
    const trFile = join(trDir, "transcript.jsonl");
    writeFileSync(
      trFile,
      `${JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", content: "Hello worker" })}\n`,
    );

    const paseo = makeMockPaseo({
      "agy-live": {
        id: "agy-live",
        provider: "antigravity",
        persistence: {
          provider: "antigravity",
          sessionId: coordId,
        } as PaseoAgent["persistence"],
      },
    });

    const events: SwarmMemberTranscriptEvent[] = [];
    const controller = new AbortController();
    watchMemberTranscript(paseo, "agy-live", "worker", { tail: 50, pollIntervalMs: 500 }, {
      paseo,
      signal: controller.signal,
      push: async (ev) => {
        events.push(SwarmMemberTranscriptEventSchema.parse(ev));
      },
    });

    await waitFor(() => events.length >= 1 && events[0].totalSteps === 1);
    assert.equal(events[0].memberName, "worker");
    assert.equal(events[0].conversationId, workerId);

    appendFileSync(
      trFile,
      `${JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "Done!" })}\n`,
    );
    await waitFor(() => events.some((e) => e.totalSteps === 2));

    controller.abort();
    const countAtAbort = events.length;
    appendFileSync(
      trFile,
      `${JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", content: "Ignored" })}\n`,
    );
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(events.length, countAtAbort);
  });

  it("index.server.ts wires settings and all 6 contracts cleanly", async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    let registeredSettingsId = "";

    const mockServer = {
      registerSettings: (def: { id: string }) => {
        registeredSettingsId = def.id;
        return {
          read: async () => ({ status: "ready", values: { pollIntervalMs: "2000" } }),
          subscribe: () => () => {},
        };
      },
      handle: (contract: { name: string }, handler: (...args: unknown[]) => unknown) => {
        handlers.set(contract.name, handler);
        return () => {
          handlers.delete(contract.name);
        };
      },
    } as unknown as PluginServerContext;

    const cleanup = contributeServer(mockServer);
    assert.equal(registeredSettingsId, "preferences");
    assert.deepEqual([...handlers.keys()].sort(), [
      "swarm.frame-image",
      "swarm.member-transcript",
      "swarm.messages-page",
      "swarm.raw",
      "swarm.status-batch",
      "swarm.watch",
    ]);

    const paseo = makeMockPaseo({
      "agy-live": {
        id: "agy-live",
        provider: "antigravity",
        persistence: { provider: "antigravity", sessionId: coordId } as PaseoAgent["persistence"],
      },
      "agy-none": {
        id: "agy-none",
        provider: "antigravity",
        persistence: { provider: "antigravity", sessionId: noSwarmId } as PaseoAgent["persistence"],
      },
      "claude-1": { id: "claude-1", provider: "claude" },
    });

    const batchHandler = handlers.get("swarm.status-batch")!;
    const batch = SwarmStatusBatchOutputSchema.parse(
      await batchHandler({ agentIds: ["agy-live", "agy-none", "claude-1"] }, { paseo }),
    );
    assert.equal(batch.byAgentId["agy-live"].hasSwarm, true);
    assert.equal(batch.byAgentId["agy-none"].hasSwarm, false);
    assert.equal(batch.byAgentId["claude-1"].hasSwarm, false);

    const rawHandler = handlers.get("swarm.raw")!;
    const raw = SwarmRawOutputSchema.parse(await rawHandler({ agentId: "agy-live" }, { paseo }));
    assert.ok(raw.members.includes("Dynamic Swarm"));

    const pageHandler = handlers.get("swarm.messages-page")!;
    const page = SwarmMessagesPageOutputSchema.parse(
      await pageHandler({ agentId: "agy-live", before: 2, limit: 1 }, { paseo }),
    );
    assert.equal(page.messages.length, 1);

    const imgHandler = handlers.get("swarm.frame-image")!;
    const denied = SwarmFrameImageOutputSchema.parse(
      await imgHandler({ agentId: "agy-live", path: "/etc/passwd" }, { paseo }),
    );
    assert.equal(denied.dataUrl, null);
    assert.ok(denied.error);

    if (typeof cleanup === "function") cleanup();
  });
});
