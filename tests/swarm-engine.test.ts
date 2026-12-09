import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  SwarmFrameImageOutputSchema,
  SwarmMemberTranscriptEventSchema,
  SwarmMessagesPageOutputSchema,
  SwarmRawOutputSchema,
  SwarmSnapshotSchema,
  SwarmStatusSummarySchema,
  TranscriptStepSchema,
  type SwarmMessage,
} from "../shared/contracts";
import { resetResolveCaches, resolveSwarmByConversationId } from "../server/agy-resolve";
import {
  buildSwarmSnapshot,
  channelMentions,
  extractCitations,
  mentions,
  mentionsOf,
  readBrainImage,
  readMemberRosterStatus,
  readMemberTranscript,
  readMessagesPage,
  readRawSwarmFiles,
  readSwarmStatusSummary,
  resetEngineCaches,
  sliceEarlierMessages,
} from "../server/swarm-engine";

// 1x1 transparent PNG
const TINY_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

describe("swarm-engine: pure parsing & pagination helpers", () => {
  it("extracts @mentions, shard prefixes, @all, and ignores email-like tokens", () => {
    const names = ["coordinator", "worker-1", "worker-2", "ui-core"];

    const r1 = mentionsOf("Hey @Worker-1 and @UI-CORE, check user@worker-2.dev!", names);
    assert.deepEqual(r1.mentions, ["worker-1", "ui-core"]);
    assert.equal(r1.all, false);

    // Shard group prefix `@worker` matches both worker-1 and worker-2
    const r2 = mentionsOf("@worker please sync with @ALL", names);
    assert.deepEqual(r2.mentions, ["worker-1", "worker-2"]);
    assert.equal(r2.all, true);

    assert.equal(mentions("Ping @all now", "ui-core"), true);
    assert.equal(mentions("Ping @ui-core-extra", "ui-core"), false);
  });

  it("extracts #seq citations while ignoring URLs, #0, and self-citations", () => {
    assert.deepEqual(
      extractCitations("Follow up on #4 and #12 (see https://example.com/pr#99 and #4 again, #0, #7)", 7),
      [4, 12],
    );
    assert.deepEqual(extractCitations("Color #123456 vs ref #3 in foo#8", 0), [123456, 3]);
    assert.deepEqual(extractCitations("No hashes here", 1), []);
  });

  it("extracts @#channel mentions cleanly", () => {
    assert.deepEqual(channelMentions("Looping @#backend and @#frontend-ui, ignore foo@#bar and @#all"), [
      "backend",
      "frontend-ui",
    ]);
  });

  it("sliceEarlierMessages handles backward paging, fromSeq jumps, and edge clamping", () => {
    const all: SwarmMessage[] = Array.from({ length: 25 }, (_, i) => ({
      seq: i + 1,
      agent: i % 2 === 0 ? "coordinator" : "worker",
      text: `Message ${i + 1}`,
      time: "2026-12-09 16:00:00",
      timeMs: 1796803200000 + i * 1000,
      mentions: [],
      all: false,
      channelMentions: [],
      citations: [],
    }));

    // Standard backward page [10, 20)
    const p1 = SwarmMessagesPageOutputSchema.parse(
      sliceEarlierMessages(all, { before: 20, limit: 10 }),
    );
    assert.equal(p1.offset, 10);
    assert.equal(p1.before, 20);
    assert.equal(p1.totalMessages, 25);
    assert.equal(p1.messages.length, 10);
    assert.equal(p1.messages[0].seq, 11);
    assert.equal(p1.messages[9].seq, 20);

    // Page-aligned jump covering fromSeq=3 with before=20, limit=6 -> spans 3 pages back = offset 2
    const pJump = SwarmMessagesPageOutputSchema.parse(
      sliceEarlierMessages(all, { before: 20, limit: 6, fromSeq: 3 }),
    );
    assert.equal(pJump.offset, 2);
    assert.equal(pJump.messages[0].seq, 3);
    assert.equal(pJump.messages[pJump.messages.length - 1].seq, 20);

    // Clamping edge cases
    const pEmpty = SwarmMessagesPageOutputSchema.parse(sliceEarlierMessages(all, { before: 0, limit: 10 }));
    assert.deepEqual(pEmpty, { messages: [], offset: 0, before: 0, totalMessages: 25 });

    const pMissingSeq = SwarmMessagesPageOutputSchema.parse(
      sliceEarlierMessages(all, { before: 10, limit: 5, fromSeq: 999 }),
    );
    assert.deepEqual(pMissingSeq, { messages: [], offset: 10, before: 10, totalMessages: 25 });
  });
});

describe("swarm-engine: multi-worker, killed members, role exclusion, and pagination fixtures", () => {
  let tmpRoot = "";
  let appData = "";
  const coordId = "10101010-1010-4010-8010-101010101010";
  const workerAId = "20202020-2020-4020-8020-202020202020";
  const killedId = "30303030-3030-4030-8030-303030303030";
  const monitorId = "40404040-4040-4040-8040-404040404040";

  before(() => {
    resetResolveCaches();
    resetEngineCaches();
    tmpRoot = mkdtempSync(join(tmpdir(), "paseo-swarm-multi-test-"));
    appData = join(tmpRoot, "app-data");
    const swarmDir = join(appData, "brain", coordId, ".system_generated", "swarm");
    mkdirSync(swarmDir, { recursive: true });
    mkdirSync(join(appData, "brain", workerAId, ".system_generated", "logs"), { recursive: true });
    mkdirSync(join(appData, "brain", coordId, ".system_generated", "logs"), { recursive: true });

    writeFileSync(
      join(swarmDir, "members.json"),
      JSON.stringify({
        title: "Add Query Cache",
        members: {
          coordinator: { conversation_id: coordId, role: "coordinator", model: "gemini-4-neon-xhigh", wake_mode: "mentions", last_read_seq: 25, killed: false },
          worker: { conversation_id: workerAId, role: "worker", model: "gemini-4-neon-xhigh", wake_mode: "mentions", last_read_seq: 25, killed: false },
          retired: { conversation_id: killedId, role: "worker", model: "gemini-4-neon-xhigh", wake_mode: "mentions", last_read_seq: 10, killed: true },
          monitor: { conversation_id: monitorId, role: "monitor", model: "gemini-4-neon-xhigh", wake_mode: "anything", last_read_seq: 25, killed: false },
        },
      }),
    );

    writeFileSync(
      join(swarmDir, "plan.json"),
      JSON.stringify({
        goal: { title: "Add query cache", line: "Implement cache and verify tests." },
        tasks: { worker: "Implement LRU store", retired: "Initial draft", monitor: "Watch for stalls" },
        threads: [{ id: "t-cache", title: "Query Cache", goal: "Ship cache cleanly", tasks: ["worker", "retired", "monitor"] }],
      }),
    );

    const lines: string[] = [];
    for (let seq = 1; seq <= 25; seq += 1) {
      const sender = seq % 2 === 1 ? "coordinator" : "worker";
      const target = sender === "coordinator" ? "@worker" : "@coordinator";
      lines.push(
        JSON.stringify({
          seq,
          agent: sender,
          text: `${target} step #${seq} update`,
          time: `2026-12-09 12:${String(seq).padStart(2, "0")}:00`,
        }),
      );
    }
    writeFileSync(join(swarmDir, "board.jsonl"), `${lines.join("\n")}\n`);

    const workerTranscript = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", content: "Implement LRU store" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        thinking: "**Writing unit tests**",
        tool_calls: [{ name: "run_command", args: { toolSummary: "\"Run unit tests\"" } }],
      }),
      JSON.stringify({ step_index: 2, type: "GENERIC", status: "DONE", content: "All tests pass" }),
      JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", content: "Completed LRU store." }),
    ];
    writeFileSync(
      join(appData, "brain", workerAId, ".system_generated", "logs", "transcript.jsonl"),
      `${workerTranscript.join("\n")}\n`,
    );
    writeFileSync(
      join(appData, "brain", coordId, ".system_generated", "logs", "transcript.jsonl"),
      `${JSON.stringify({ step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "All done." })}\n`,
    );
  });

  after(() => {
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("parses multi-worker swarm, excludes role workers from edges/counts, and validates Zod schemas", () => {
    const snap = buildSwarmSnapshot(appData, coordId, {
      viewerConversationId: coordId,
      viewerMember: "coordinator",
    });
    const parsed = SwarmSnapshotSchema.parse(snap);

    assert.equal(parsed.hasSwarm, true);
    assert.equal(parsed.swarmId, coordId);
    assert.equal(parsed.member, "coordinator");
    assert.equal(parsed.killedCount, 1);
    assert.ok(parsed.edges.length > 0);

    const mon = parsed.members.find((m) => m.name === "monitor");
    assert.ok(mon);
    assert.equal(mon.roleWorker, true);
    const nonRoleCount = parsed.members.filter((m) => !m.roleWorker && !m.narrator).length;
    assert.equal(parsed.activeCount + parsed.waitingCount + parsed.killedCount, nonRoleCount);

    for (const edge of parsed.edges) {
      assert.notEqual(edge.from, "monitor");
      assert.notEqual(edge.to, "monitor");
    }

    const summary = SwarmStatusSummarySchema.parse(readSwarmStatusSummary(appData, coordId, "coordinator"));
    assert.equal(summary.hasSwarm, true);
    assert.equal(summary.head, 25);

    const raw = SwarmRawOutputSchema.parse(readRawSwarmFiles(appData, coordId));
    assert.ok(raw.members.includes("worker"));
    assert.ok(raw.plan.includes("Add query cache"));

    const tr = readMemberTranscript(appData, workerAId, 50);
    assert.equal(tr.totalSteps, 4);
    for (const step of tr.steps) TranscriptStepSchema.parse(step);
    SwarmMemberTranscriptEventSchema.parse({
      memberName: "worker",
      conversationId: workerAId,
      status: "waiting",
      totalSteps: tr.totalSteps,
      steps: tr.steps,
    });
  });

  it("paginates older messages with tail slicing and resolves swarm from worker conversationId", () => {
    const resolved = resolveSwarmByConversationId(workerAId, [appData]);
    assert.ok(resolved);
    assert.equal(resolved.member, "worker");

    const snap = SwarmSnapshotSchema.parse(
      buildSwarmSnapshot(resolved.appData, resolved.swarmId, {
        viewerConversationId: workerAId,
        viewerMember: resolved.member,
        tail: 10,
      }),
    );
    assert.equal(snap.messages.length, 10);
    assert.equal(snap.messagesOffset, 15);

    const page = SwarmMessagesPageOutputSchema.parse(
      readMessagesPage(appData, coordId, { before: snap.messagesOffset, limit: 10 }),
    );
    assert.equal(page.messages.length, 10);
    assert.equal(page.before, 15);
    assert.equal(page.offset, 5);
  });
});

describe("swarm-engine: synthetic fixtures (edges, channels, narrator view, transcripts, images)", () => {
  let tmpRoot = "";
  let appData = "";
  const coordId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const aliceId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const bobId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const narratorId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const monitorId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

  let validShotPath = "";
  let outsideShotPath = "";
  let escapeSymlinkPath = "";
  let inBrainTextFile = "";
  let spoofedExtSymlink = "";
  let hugeImagePath = "";

  before(() => {
    resetResolveCaches();
    resetEngineCaches();
    tmpRoot = mkdtempSync(join(tmpdir(), "paseo-swarm-engine-test-"));
    appData = join(tmpRoot, "appData");

    const sDir = join(appData, "brain", coordId, ".system_generated", "swarm");
    mkdirSync(sDir, { recursive: true });
    mkdirSync(join(appData, "brain", aliceId, ".system_generated", "logs"), { recursive: true });
    mkdirSync(join(appData, "brain", bobId, ".system_generated", "logs"), { recursive: true });
    mkdirSync(join(appData, "brain", narratorId, ".system_generated", "logs"), { recursive: true });
    mkdirSync(join(appData, "brain", coordId, ".system_generated", "logs"), { recursive: true });

    // Images & security fixtures
    validShotPath = join(appData, "brain", aliceId, "preview.png");
    writeFileSync(validShotPath, TINY_PNG_BYTES);

    outsideShotPath = join(tmpRoot, "outside.png");
    writeFileSync(outsideShotPath, TINY_PNG_BYTES);

    escapeSymlinkPath = join(appData, "brain", aliceId, "symlink-escape.png");
    symlinkSync(outsideShotPath, escapeSymlinkPath);

    inBrainTextFile = join(appData, "brain", aliceId, "notes.txt");
    writeFileSync(inBrainTextFile, "plain text secret");

    spoofedExtSymlink = join(appData, "brain", aliceId, "spoofed.png");
    symlinkSync(inBrainTextFile, spoofedExtSymlink);

    hugeImagePath = join(appData, "brain", aliceId, "huge.png");
    writeFileSync(hugeImagePath, Buffer.alloc(5 * 1024 * 1024 + 16, 0));

    // members.json
    writeFileSync(
      join(sDir, "members.json"),
      JSON.stringify({
        title: "Synthetic Verification Swarm",
        members: {
          coordinator: {
            conversation_id: coordId,
            role: "coordinator",
            model: "gemini-4-neon-xhigh",
            wake_mode: "mentions",
            last_read_seq: 2,
            killed: false,
          },
          alice: {
            conversation_id: aliceId,
            role: "worker",
            model: "gemini-4-neon-xhigh",
            workspace_mode: "share",
            wake_mode: "mentions",
            last_read_seq: 1,
            killed: false,
          },
          bob: {
            conversation_id: bobId,
            role: "worker",
            model: "gemini-4-neon-xhigh",
            wake_mode: "any",
            last_read_seq: 4,
            killed: false,
          },
          narrator: {
            conversation_id: narratorId,
            role: "narrator",
            model: "gemini-4-neon-xhigh",
            wake_mode: "any",
            last_read_seq: 4,
            killed: false,
          },
          monitor: {
            conversation_id: monitorId,
            role: "worker",
            model: "gemini-4-neon-xhigh",
            wake_mode: "mentions",
            last_read_seq: 4,
            killed: false,
          },
        },
      }),
    );

    // plan.json
    writeFileSync(
      join(sDir, "plan.json"),
      JSON.stringify({
        goal: { title: "Ship Plugin", line: "Verify every component end to end." },
        tasks: { alice: "Build UI", bob: "Fix quota error" },
        threads: [{ id: "t1", title: "Core", goal: "Deliver UI & Server", tasks: ["alice", "bob"] }],
      }),
    );

    // view.json + view.html
    writeFileSync(
      join(sDir, "view.json"),
      JSON.stringify({
        version: 1,
        as_of_seq: 4,
        updated_at: "2026-12-09T08:05:00Z",
        headline: "UI ready; bob hit quota",
        phase: { label: "Verify", index: 2, total: 3 },
        attention: [
          {
            id: "att-bob",
            kind: "quota",
            severity: "high",
            title: "Bob hit 429",
            why: "Rate limited on model",
            refs: [{ seq: 4 }, { member: "bob" }],
          },
        ],
        workstreams: [{ id: "ws-ui", title: "UI", owners: ["alice"], state: "done", refs: [{ seq: 3 }] }],
        milestones: [{ id: "ms-1", text: "Screenshot verified", refs: [{ seq: 3 }] }],
        risks: [],
      }),
    );
    writeFileSync(join(sDir, "view.html"), "<main><h1>Narrator View</h1></main>");

    // board.jsonl (includes @all, direct @mention, #seq citation, valid & invalid screenshots, channel control)
    const boardLines = [
      {
        seq: 1,
        agent: "coordinator",
        text: "@all kickoff! @alice owns UI.",
        time: "2026-12-09 16:00:00",
      },
      {
        seq: 2,
        agent: "coordinator",
        text: "Created #ui",
        time: "2026-12-09 16:00:10",
        control: { op: "create", channel: "ui", topic: "UI discussion" },
      },
      {
        seq: 3,
        agent: "alice",
        text: `@coordinator #1 done!\nScreenshot: ${validShotPath} | Main board view\nScreenshot: ${outsideShotPath} | Should be rejected\nScreenshot: ${escapeSymlinkPath} | Symlink should be rejected`,
        time: "2026-12-09 16:02:00",
      },
      {
        seq: 4,
        agent: "bob",
        text: "@coordinator referencing #1 and #3, hitting quota",
        time: "2026-12-09 16:03:00",
      },
    ];
    writeFileSync(
      join(sDir, "board.jsonl"),
      boardLines.map((l) => JSON.stringify(l)).join("\n") + "\n",
    );

    // Alice's transcript: working with tool call + thinking + user input + system msg
    const aliceSteps = [
      {
        step_index: 0,
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-09T08:00:00Z",
        content: "Start building the UI.",
      },
      {
        step_index: 1,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-09T08:00:02Z",
        content:
          "The following is a <SYSTEM_MESSAGE>\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-09T08:00:02Z sender=system priority=HIGH content=[swarm] new board message #1\n</SYSTEM_MESSAGE>",
      },
      {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-09T08:01:00Z",
        thinking: "**Checking component layout**\nInspecting theme tokens.",
        tool_calls: [
          { name: "read_file", args: { Path: "/tmp/BoardTab.tsx", toolSummary: "Read BoardTab" } },
        ],
        content: "Reading files now.",
      },
    ];
    writeFileSync(
      join(appData, "brain", aliceId, ".system_generated", "logs", "transcript.jsonl"),
      aliceSteps.map((s) => JSON.stringify(s)).join("\n") + "\n",
    );

    // Bob's transcript: ends with ERROR_MESSAGE containing quota/429
    const bobSteps = [
      {
        step_index: 0,
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-09T08:00:00Z",
        content: "Run server verification",
      },
      {
        step_index: 1,
        type: "ERROR_MESSAGE",
        status: "ERROR",
        created_at: "2026-12-09T08:03:00Z",
        error: "HTTP 429 RESOURCE_EXHAUSTED: quota exceeded",
      },
    ];
    writeFileSync(
      join(appData, "brain", bobId, ".system_generated", "logs", "transcript.jsonl"),
      bobSteps.map((s) => JSON.stringify(s)).join("\n") + "\n",
    );

    // Coordinator's transcript: ended turn asking a question -> waiting + replyAsk
    const coordSteps = [
      {
        step_index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-09T08:04:00Z",
        content: "Everything looks ready. Should we deploy to production?",
      },
    ];
    const coordTrPath = join(appData, "brain", coordId, ".system_generated", "logs", "transcript.jsonl");
    writeFileSync(coordTrPath, coordSteps.map((s) => JSON.stringify(s)).join("\n") + "\n");

    // Narrator's transcript: parked in swarm_wait -> waiting
    const narratorSteps = [
      {
        step_index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "swarm_wait", args: { since: 4 } }],
      },
      {
        step_index: 1,
        type: "GENERIC",
        status: "DONE",
        content: "Waiting for posts",
      },
    ];
    writeFileSync(
      join(appData, "brain", narratorId, ".system_generated", "logs", "transcript.jsonl"),
      narratorSteps.map((s) => JSON.stringify(s)).join("\n") + "\n",
    );
  });

  after(() => {
    resetResolveCaches();
    resetEngineCaches();
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("builds complete validated snapshot with edges, frames, narrator view, attention, unread, and plan", () => {
    const snap = SwarmSnapshotSchema.parse(
      buildSwarmSnapshot(appData, coordId, {
        viewerConversationId: coordId,
        viewerMember: "coordinator",
      }),
    );

    assert.equal(snap.hasSwarm, true);
    assert.equal(snap.title, "Synthetic Verification Swarm");
    assert.equal(snap.head, 4);
    assert.deepEqual(snap.channels, ["ui"]);

    // Task workers: coordinator (waiting), alice (working), bob (working w/ ERROR_MESSAGE)
    // Role workers: narrator, monitor (excluded from active/waiting/killed counts)
    const alice = snap.members.find((m) => m.name === "alice")!;
    const bob = snap.members.find((m) => m.name === "bob")!;
    const coord = snap.members.find((m) => m.name === "coordinator")!;
    const narrator = snap.members.find((m) => m.name === "narrator")!;
    const monitor = snap.members.find((m) => m.name === "monitor")!;

    assert.equal(alice.status, "working");
    assert.equal(alice.activity, "Read BoardTab");
    assert.equal(alice.activityKind, "tool");
    assert.equal(alice.workspaceMode, "share");

    assert.equal(bob.failure?.kind, "quota");
    assert.equal(coord.status, "waiting");
    assert.equal(coord.replied, true);
    assert.equal(coord.replyAsk, "Should we deploy to production?");
    assert.equal(narrator.narrator, true);
    assert.equal(narrator.roleWorker, true);
    assert.equal(monitor.roleWorker, true);
    assert.equal(snap.narratorState, "waiting");

    // System attention includes bob's quota error
    assert.ok(snap.systemAttention.some((a) => a.member === "bob" && a.kind === "quota"));

    // First unread seq for coordinator (last_read_seq = 2 -> seq 3 by alice)
    assert.equal(snap.firstUnreadSeq, 3);

    // Edges: coordinator->alice (direct=1, viaAll=0), coordinator->bob (direct=0, viaAll=1),
    // alice->coordinator (direct=1), bob->coordinator (direct=1); NO monitor/narrator edges
    const edge = (from: string, to: string) => snap.edges.find((e) => e.from === from && e.to === to);
    assert.deepEqual(edge("coordinator", "alice"), {
      from: "coordinator",
      to: "alice",
      count: 1,
      direct: 1,
      viaAll: 0,
    });
    assert.deepEqual(edge("coordinator", "bob"), {
      from: "coordinator",
      to: "bob",
      count: 1,
      direct: 0,
      viaAll: 1,
    });
    assert.equal(edge("coordinator", "monitor"), undefined);
    assert.equal(edge("coordinator", "narrator"), undefined);

    // Citations parsed on message #4
    const msg4 = snap.messages.find((m) => m.seq === 4)!;
    assert.deepEqual(msg4.citations, [1, 3]);

    // Frames: ONLY validShotPath survived; outsideShotPath & escapeSymlinkPath were rejected!
    assert.equal(snap.frames.length, 1);
    assert.equal(snap.frames[0].path, validShotPath);
    assert.equal(snap.frames[0].caption, "Main board view");

    // View & Plan parsed
    assert.equal(snap.view?.exists, true);
    assert.equal(snap.view?.json?.headline, "UI ready; bob hit quota");
    assert.equal(snap.view?.html, "<main><h1>Narrator View</h1></main>");
    assert.equal(snap.plan?.goal?.title, "Ship Plugin");

    // Member roster status lookup
    const rosterStatus = readMemberRosterStatus(appData, coordId, "alice");
    assert.deepEqual(rosterStatus, { conversationId: aliceId, status: "working" });

    // Status summary attentionCount includes systemAttention (1: bob quota) + view.json attention (1)
    const summary = SwarmStatusSummarySchema.parse(
      readSwarmStatusSummary(appData, coordId, "coordinator"),
    );
    assert.equal(summary.attentionCount, 2);
  });

  it("detects stuck working member (>10m stale transcript)", () => {
    const aliceTrPath = join(appData, "brain", aliceId, ".system_generated", "logs", "transcript.jsonl");
    const oldTime = new Date(Date.now() - 15 * 60 * 1000);
    utimesSync(aliceTrPath, oldTime, oldTime);

    const snap = buildSwarmSnapshot(appData, coordId, { viewerMember: "coordinator" });
    assert.ok(snap.systemAttention.some((a) => a.member === "alice" && a.kind === "stuck"));
  });

  it("readMemberTranscript parses USER_INPUT, SYSTEM_MESSAGE, PLANNER_RESPONSE, and ERROR_MESSAGE", () => {
    const aliceTr = readMemberTranscript(appData, aliceId, 20);
    assert.equal(aliceTr.totalSteps, 3);
    assert.equal(aliceTr.steps.length, 3);
    assert.equal(aliceTr.steps[0].type, "USER_INPUT");
    assert.equal(aliceTr.steps[1].type, "SYSTEM_MESSAGE");
    assert.ok(aliceTr.steps[1].text?.includes("[swarm] new board message #1"));
    assert.equal(aliceTr.steps[2].type, "PLANNER_RESPONSE");
    assert.ok(aliceTr.steps[2].thinking?.includes("Checking component layout"));
    assert.equal(aliceTr.steps[2].toolCalls?.[0]?.name, "read_file");
    assert.equal(aliceTr.steps[2].toolCalls?.[0]?.summary, "Read BoardTab");

    const bobTr = readMemberTranscript(appData, bobId, 20);
    assert.equal(bobTr.steps[1].type, "ERROR_MESSAGE");
    assert.ok(bobTr.steps[1].error?.includes("RESOURCE_EXHAUSTED"));

    // Invalid / escaping convId returns empty
    const escaped = readMemberTranscript(appData, "../etc", 20);
    assert.deepEqual(escaped.steps, []);
    assert.equal(escaped.totalSteps, 0);
  });

  it("readBrainImage serves valid in-brain images and rejects path traversal, symlinks, bad exts, and >5MB files", () => {
    const ok = SwarmFrameImageOutputSchema.parse(readBrainImage(appData, validShotPath));
    assert.equal(ok.mimeType, "image/png");
    assert.ok(ok.dataUrl?.startsWith("data:image/png;base64,"));

    // Out-of-brain paths
    const passwd = SwarmFrameImageOutputSchema.parse(readBrainImage(appData, "/etc/passwd"));
    assert.equal(passwd.dataUrl, null);
    assert.ok(passwd.error);

    const outside = SwarmFrameImageOutputSchema.parse(readBrainImage(appData, outsideShotPath));
    assert.equal(outside.dataUrl, null);
    assert.ok(outside.error);

    const traversal = SwarmFrameImageOutputSchema.parse(
      readBrainImage(appData, `${appData}/brain/${aliceId}/../../../outside.png`),
    );
    assert.equal(traversal.dataUrl, null);
    assert.ok(traversal.error);

    // Symlink escaping brain/
    const symlinkEscape = SwarmFrameImageOutputSchema.parse(
      readBrainImage(appData, escapeSymlinkPath),
    );
    assert.equal(symlinkEscape.dataUrl, null);
    assert.ok(symlinkEscape.error);

    // Unsupported extension inside brain/
    const badExt = SwarmFrameImageOutputSchema.parse(readBrainImage(appData, inBrainTextFile));
    assert.equal(badExt.dataUrl, null);
    assert.ok(badExt.error);

    // Symlink inside brain/ spoofing .png extension pointing to .txt file
    const spoofedExt = SwarmFrameImageOutputSchema.parse(readBrainImage(appData, spoofedExtSymlink));
    assert.equal(spoofedExt.dataUrl, null, "Symlink .png -> .txt inside brain must be rejected");
    assert.ok(spoofedExt.error);

    // File exceeding 5 MB cap
    const huge = SwarmFrameImageOutputSchema.parse(readBrainImage(appData, hugeImagePath));
    assert.equal(huge.dataUrl, null);
    assert.ok(huge.error?.includes("5 MB"));
  });
});
