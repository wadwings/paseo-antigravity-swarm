import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import {
  brainPath,
  canonicalBrainFile,
  extractAgyConversationIdFromAgent,
  extractAgySessionId,
  isAgyProvider,
  isQualifiedId,
  isValidId,
  resetResolveCaches,
  resolveAgentConversationId,
  resolveAgentInfo,
  resolveSwarmByConversationId,
  withinBrain,
} from "../server/agy-resolve";

const SAMPLE_UUID_A = "11111111-1111-4111-8111-111111111111";
const SAMPLE_UUID_B = "22222222-2222-4222-8222-222222222222";
const SAMPLE_QUALIFIED = "v1/prod-realm/alice@host-1/conv_abc-123";

describe("agy-resolve: session & agent ID extraction", () => {
  it("recognizes official and plus Antigravity providers only", () => {
    assert.equal(isAgyProvider("antigravity"), true);
    assert.equal(isAgyProvider("antigravity-plus"), true);
    assert.equal(isAgyProvider("claude"), false);
    assert.equal(isAgyProvider("codex"), false);
    assert.equal(isAgyProvider(""), false);
    assert.equal(isAgyProvider(null), false);
    assert.equal(isAgyProvider(undefined), false);
  });

  it("extractAgySessionId extracts raw UUIDs from sessionId and nativeHandle", () => {
    assert.equal(
      extractAgySessionId({ provider: "antigravity", sessionId: SAMPLE_UUID_A }),
      SAMPLE_UUID_A,
    );
    assert.equal(
      extractAgySessionId({
        provider: "antigravity",
        sessionId: "",
        nativeHandle: `  ${SAMPLE_UUID_B}  `,
      }),
      SAMPLE_UUID_B,
    );
  });

  it("extractAgySessionId extracts UUIDs from plugin:{version:1,data:{sessionId}} handles", () => {
    const pluginHandle = `plugin:${JSON.stringify({
      version: 1,
      data: { sessionId: SAMPLE_UUID_A },
    })}`;
    assert.equal(
      extractAgySessionId({ provider: "antigravity", sessionId: pluginHandle }),
      SAMPLE_UUID_A,
    );
    assert.equal(
      extractAgySessionId({
        provider: "antigravity-plus",
        nativeHandle: `plugin:${JSON.stringify({
          version: 1,
          data: { conversationId: SAMPLE_UUID_B },
        })}`,
      }),
      SAMPLE_UUID_B,
    );
  });

  it("extractAgySessionId supports qualified v1 conversation IDs and rejects invalid values", () => {
    assert.equal(isQualifiedId(SAMPLE_QUALIFIED), true);
    assert.equal(isValidId(SAMPLE_QUALIFIED), true);
    assert.equal(isValidId("../escape"), false);
    assert.equal(isQualifiedId("v1/realm/../leaf"), false);

    assert.equal(
      extractAgySessionId({
        sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: SAMPLE_QUALIFIED } })}`,
      }),
      SAMPLE_QUALIFIED,
    );

    assert.equal(extractAgySessionId(null), null);
    assert.equal(extractAgySessionId(undefined), null);
    assert.equal(extractAgySessionId({ sessionId: "not-a-uuid" }), null);
    assert.equal(extractAgySessionId({ sessionId: "plugin:{bad json" }), null);
    assert.equal(
      extractAgySessionId({ sessionId: 'plugin:{"version":1,"data":{"sessionId":"../etc"}}' }),
      null,
    );
  });

  it("extractAgyConversationIdFromAgent filters non-Antigravity providers and uses runtimeInfo fallback", () => {
    const agyAgent = {
      id: "agent-1",
      provider: "antigravity",
      persistence: {
        provider: "antigravity",
        sessionId: `plugin:{"version":1,"data":{"sessionId":"${SAMPLE_UUID_A}"}}`,
      },
    } as unknown as PaseoAgent;
    assert.equal(extractAgyConversationIdFromAgent(agyAgent), SAMPLE_UUID_A);

    const plusAgent = {
      id: "agent-2",
      provider: "antigravity-plus",
      runtimeInfo: { sessionId: SAMPLE_UUID_B },
    } as unknown as PaseoAgent;
    assert.equal(extractAgyConversationIdFromAgent(plusAgent), SAMPLE_UUID_B);

    const claudeAgent = {
      id: "agent-3",
      provider: "claude",
      persistence: { provider: "claude", sessionId: SAMPLE_UUID_A },
    } as unknown as PaseoAgent;
    assert.equal(extractAgyConversationIdFromAgent(claudeAgent), null);
  });

  it("resolveAgentInfo handles current(), refresh() fallback, and non-Antigravity agents", async () => {
    resetResolveCaches();

    const makePaseo = (
      currentAgent: Partial<PaseoAgent> | null,
      refreshedAgent: Partial<PaseoAgent> | null,
    ): PaseoApi =>
      ({
        agents: {
          ref: () => ({
            current: () => currentAgent as PaseoAgent | null,
            refresh: async () => (refreshedAgent ? { agent: refreshedAgent as PaseoAgent } : null),
          }),
        },
      }) as unknown as PaseoApi;

    const nonAgy = await resolveAgentInfo(
      makePaseo({ id: "c1", provider: "codex", title: "Codex Chat" }, null),
      "c1",
    );
    assert.deepEqual(nonAgy, { conversationId: null, title: "Codex Chat" });

    const fromRefresh = await resolveAgentInfo(
      makePaseo(
        { id: "a1", provider: "antigravity", title: "Initial" },
        {
          id: "a1",
          provider: "antigravity",
          title: "Swarm Coord",
          persistence: {
            provider: "antigravity",
            sessionId: `plugin:{"version":1,"data":{"sessionId":"${SAMPLE_UUID_A}"}}`,
          } as PaseoAgent["persistence"],
        },
      ),
      "a1",
    );
    assert.deepEqual(fromRefresh, { conversationId: SAMPLE_UUID_A, title: "Swarm Coord" });

    const convIdOnly = await resolveAgentConversationId(
      makePaseo(
        {
          id: "a2",
          provider: "antigravity-plus",
          persistence: {
            provider: "antigravity-plus",
            sessionId: SAMPLE_UUID_B,
          } as PaseoAgent["persistence"],
        },
        null,
      ),
      "a2",
    );
    assert.equal(convIdOnly, SAMPLE_UUID_B);
  });
});

describe("agy-resolve: path traversal & brain containment", () => {
  let tmpRoot = "";
  let appData = "";
  let outsideFile = "";
  let insideFile = "";
  let insideDir = "";
  let escapeSymlink = "";

  before(() => {
    resetResolveCaches();
    tmpRoot = mkdtempSync(join(tmpdir(), "paseo-swarm-resolve-test-"));
    appData = join(tmpRoot, "appData");
    const brain = join(appData, "brain");
    insideDir = join(brain, SAMPLE_UUID_A);
    mkdirSync(insideDir, { recursive: true });
    insideFile = join(insideDir, "shot.png");
    writeFileSync(insideFile, "png-bytes");

    outsideFile = join(tmpRoot, "secret.png");
    writeFileSync(outsideFile, "secret");

    escapeSymlink = join(insideDir, "escape.png");
    symlinkSync(outsideFile, escapeSymlink);
  });

  after(() => {
    resetResolveCaches();
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("withinBrain allows in-brain files/dirs and rejects escapes, symlinks, and non-files when fileOnly=true", () => {
    assert.equal(withinBrain(appData, insideFile, true), true);
    assert.equal(withinBrain(appData, insideDir, false), true);
    assert.equal(withinBrain(appData, insideDir, true), false);

    assert.equal(withinBrain(appData, "/etc/passwd", true), false);
    assert.equal(withinBrain(appData, outsideFile, true), false);
    assert.equal(withinBrain(appData, join(appData, "brain", "..", "secret.png"), true), false);
    assert.equal(withinBrain(appData, escapeSymlink, true), false);
    assert.equal(withinBrain(appData, `${insideFile}\0.png`, true), false);
    assert.equal(withinBrain(appData, join(appData, "brain"), false), false);
  });

  it("canonicalBrainFile rejects relative paths, traversal segments, percent/backslash, and escaping symlinks", () => {
    assert.ok(canonicalBrainFile(appData, insideFile));
    assert.equal(canonicalBrainFile(appData, "/etc/passwd"), null);
    assert.equal(canonicalBrainFile(appData, outsideFile), null);
    assert.equal(canonicalBrainFile(appData, escapeSymlink), null);
    assert.equal(canonicalBrainFile(appData, `${insideDir}/../${SAMPLE_UUID_A}/shot.png`), null);
    assert.equal(canonicalBrainFile(appData, `${insideDir}/./shot.png`), null);
    assert.equal(canonicalBrainFile(appData, `${insideDir}/%2e%2e/secret.png`), null);
    assert.equal(canonicalBrainFile(appData, `${insideDir}\\shot.png`), null);
    assert.equal(canonicalBrainFile(appData, "relative/shot.png"), null);
    assert.equal(canonicalBrainFile(appData, insideDir), null);
  });

  it("brainPath rejects invalid IDs and escaping relative segments", () => {
    assert.ok(brainPath(appData, SAMPLE_UUID_A, ".system_generated", "swarm"));
    assert.equal(brainPath(appData, "../etc", "passwd"), null);
    assert.equal(brainPath(appData, SAMPLE_UUID_A, "..", "..", "secret.png"), null);
  });

  it("resolveSwarmByConversationId resolves both coordinator and worker in fixture swarm", () => {
    resetResolveCaches();
    const coordId = "11111111-1111-4111-8111-111111111111";
    const workerId = "22222222-2222-4222-8222-222222222222";
    const swarmPath = join(appData, "brain", coordId, ".system_generated", "swarm");
    mkdirSync(swarmPath, { recursive: true });
    writeFileSync(
      join(swarmPath, "members.json"),
      JSON.stringify({
        title: "Fixture Swarm",
        members: {
          coordinator: { conversation_id: coordId, role: "coordinator", killed: false },
          worker: { conversation_id: workerId, role: "worker", killed: false },
        },
      }),
    );

    const asCoord = resolveSwarmByConversationId(coordId, [appData]);
    assert.ok(asCoord);
    assert.equal(asCoord.swarmId, coordId);
    assert.equal(asCoord.member, "coordinator");

    const asWorker = resolveSwarmByConversationId(workerId, [appData]);
    assert.ok(asWorker);
    assert.equal(asWorker.swarmId, coordId);
    assert.equal(asWorker.member, "worker");

    assert.equal(
      resolveSwarmByConversationId("33333333-3333-4333-8333-333333333333", [appData]),
      null,
    );
    assert.equal(resolveSwarmByConversationId("../etc", [appData]), null);
  });

  it("resolveSwarmByConversationId scans multiple appData directories cleanly", () => {
    resetResolveCaches();
    const otherAppData = join(tmpRoot, "app-data-2");
    const extraCoord = "44444444-4444-4444-8444-444444444444";
    const extraWorker = "55555555-5555-4555-8555-555555555555";
    const swarmDir = join(otherAppData, "brain", extraCoord, ".system_generated", "swarm");
    mkdirSync(swarmDir, { recursive: true });
    writeFileSync(
      join(swarmDir, "members.json"),
      JSON.stringify({
        title: "Secondary Swarm",
        members: {
          coordinator: { conversation_id: extraCoord, role: "coordinator" },
          cli: { conversation_id: extraWorker, role: "worker" },
        },
      }),
    );

    const coordResolved = resolveSwarmByConversationId(extraCoord, [appData, otherAppData]);
    assert.ok(coordResolved);
    assert.equal(coordResolved.swarmId, extraCoord);
    assert.equal(coordResolved.member, "coordinator");

    const workerResolved = resolveSwarmByConversationId(extraWorker, [appData, otherAppData]);
    assert.ok(workerResolved);
    assert.equal(workerResolved.swarmId, extraCoord);
    assert.equal(workerResolved.member, "cli");
  });
});
