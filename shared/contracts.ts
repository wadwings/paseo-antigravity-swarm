import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const SwarmMemberStatusSchema = z.enum(["working", "waiting", "killed"]);
export type SwarmMemberStatus = z.infer<typeof SwarmMemberStatusSchema>;

export const SwarmActivityKindSchema = z.enum(["tool", "thinking", ""]);
export type SwarmActivityKind = z.infer<typeof SwarmActivityKindSchema>;

export const SwarmFailureKindSchema = z.enum(["quota", "error"]);
export type SwarmFailureKind = z.infer<typeof SwarmFailureKindSchema>;

export const SwarmFailureSchema = z.object({
  kind: SwarmFailureKindSchema,
  text: z.string(),
});
export type SwarmFailure = z.infer<typeof SwarmFailureSchema>;

export const SwarmMemberSchema = z.object({
  name: z.string(),
  conversationId: z.string(),
  role: z.string(),
  model: z.string(),
  status: SwarmMemberStatusSchema,
  wakeMode: z.string(),
  workspaceMode: z.string().optional(),
  workspace: z.string().optional(),
  unread: z.number().int().nonnegative(),
  posts: z.number().int().nonnegative(),
  lastPostSeq: z.number().int().nonnegative(),
  lastPostTime: z.string(),
  lastReadSeq: z.number().int().nonnegative().optional(),
  steps: z.number().int().nonnegative(),
  activity: z.string(),
  activityKind: SwarmActivityKindSchema,
  replied: z.boolean(),
  replyAsk: z.string(),
  narrator: z.boolean(),
  roleWorker: z.boolean(),
  failure: SwarmFailureSchema.nullable(),
  transcriptMtime: z.number(),
  channels: z.array(z.string()).optional(),
});
export type SwarmMember = z.infer<typeof SwarmMemberSchema>;

export const SwarmMessageSchema = z.object({
  seq: z.number().int(),
  agent: z.string(),
  text: z.string(),
  time: z.string(),
  timeMs: z.number().nullable(),
  mentions: z.array(z.string()),
  all: z.boolean(),
  channel: z.string().optional(),
  channelMentions: z.array(z.string()),
  citations: z.array(z.number().int()),
  kind: z.string().optional(),
});
export type SwarmMessage = z.infer<typeof SwarmMessageSchema>;

export const SwarmEdgeSchema = z.object({
  from: z.string(),
  to: z.string(),
  count: z.number().int().nonnegative(),
  direct: z.number().int().nonnegative(),
  viaAll: z.number().int().nonnegative(),
});
export type SwarmEdge = z.infer<typeof SwarmEdgeSchema>;

export const SwarmPlanGoalSchema = z.object({
  title: z.string().optional(),
  line: z.string().optional(),
});
export type SwarmPlanGoal = z.infer<typeof SwarmPlanGoalSchema>;

export const SwarmPlanThreadSchema = z.object({
  id: z.string(),
  title: z.string(),
  goal: z.string().optional(),
  tasks: z.array(z.string()),
});
export type SwarmPlanThread = z.infer<typeof SwarmPlanThreadSchema>;

export const SwarmPlanSchema = z.object({
  goal: SwarmPlanGoalSchema.optional(),
  tasks: z.record(z.string(), z.string()).optional(),
  threads: z.array(SwarmPlanThreadSchema).optional(),
});
export type SwarmPlan = z.infer<typeof SwarmPlanSchema>;

export const SwarmFrameSchema = z.object({
  seq: z.number().int(),
  agent: z.string(),
  path: z.string(),
  caption: z.string(),
  time: z.string(),
  timeMs: z.number().nullable(),
});
export type SwarmFrame = z.infer<typeof SwarmFrameSchema>;

export const SwarmAttentionKindSchema = z.enum(["error", "quota", "stuck"]);
export type SwarmAttentionKind = z.infer<typeof SwarmAttentionKindSchema>;

export const SwarmSystemAttentionSchema = z.object({
  id: z.string(),
  kind: SwarmAttentionKindSchema,
  member: z.string(),
  conversationId: z.string(),
  text: z.string(),
  detail: z.string(),
  since: z.number().optional(),
});
export type SwarmSystemAttention = z.infer<typeof SwarmSystemAttentionSchema>;

export const SwarmNarratorStateSchema = z.enum([
  "absent",
  "killed",
  "paused",
  "waiting",
  "working",
]);
export type SwarmNarratorState = z.infer<typeof SwarmNarratorStateSchema>;

export const SwarmNarratorInfoSchema = z.object({
  name: z.string(),
  conversationId: z.string(),
  state: SwarmNarratorStateSchema,
  reason: z.string(),
  detail: z.string(),
  lastReadSeq: z.number().int().nonnegative(),
  transcriptMtime: z.number(),
});
export type SwarmNarratorInfo = z.infer<typeof SwarmNarratorInfoSchema>;

export const SwarmNarratorViewSchema = z.object({
  exists: z.boolean(),
  source: z.string(),
  json: z.record(z.string(), z.unknown()).nullable(),
  jsonMtime: z.number(),
  jsonError: z.string(),
  html: z.string().nullable(),
  htmlKey: z.string(),
  htmlError: z.string(),
});
export type SwarmNarratorView = z.infer<typeof SwarmNarratorViewSchema>;

export const SwarmSnapshotSchema = z.object({
  hasSwarm: z.boolean(),
  conversationId: z.string().nullable(),
  swarmId: z.string().nullable(),
  member: z.string().nullable(),
  title: z.string(),
  etag: z.string(),
  head: z.number().int().nonnegative(),
  members: z.array(SwarmMemberSchema),
  messages: z.array(SwarmMessageSchema),
  messagesOffset: z.number().int().nonnegative(),
  totalMessages: z.number().int().nonnegative(),
  pinnedMessages: z.array(SwarmMessageSchema),
  channels: z.array(z.string()),
  edges: z.array(SwarmEdgeSchema),
  plan: SwarmPlanSchema.nullable(),
  frames: z.array(SwarmFrameSchema),
  view: SwarmNarratorViewSchema.nullable(),
  narrator: SwarmNarratorInfoSchema.nullable(),
  narratorState: SwarmNarratorStateSchema,
  systemAttention: z.array(SwarmSystemAttentionSchema),
  firstUnreadSeq: z.number().int().nullable(),
  lastPostTime: z.string(),
  activeCount: z.number().int().nonnegative(),
  waitingCount: z.number().int().nonnegative(),
  killedCount: z.number().int().nonnegative(),
});
export type SwarmSnapshot = z.infer<typeof SwarmSnapshotSchema>;

export const TranscriptToolCallSchema = z.object({
  name: z.string(),
  summary: z.string(),
  argsPreview: z.string().optional(),
});
export type TranscriptToolCall = z.infer<typeof TranscriptToolCallSchema>;

export const TranscriptStepSchema = z.object({
  index: z.number().int(),
  type: z.string(),
  status: z.string(),
  timestamp: z.string().optional(),
  text: z.string().optional(),
  thinking: z.string().optional(),
  toolCalls: z.array(TranscriptToolCallSchema).optional(),
  error: z.string().optional(),
});
export type TranscriptStep = z.infer<typeof TranscriptStepSchema>;

export const SwarmStatusSummarySchema = z.object({
  hasSwarm: z.boolean(),
  title: z.string(),
  activeCount: z.number().int().nonnegative(),
  waitingCount: z.number().int().nonnegative(),
  killedCount: z.number().int().nonnegative(),
  attentionCount: z.number().int().nonnegative(),
  head: z.number().int().nonnegative(),
  member: z.string().nullable(),
});
export type SwarmStatusSummary = z.infer<typeof SwarmStatusSummarySchema>;

export const SwarmStatusBatchOutputSchema = z.object({
  byAgentId: z.record(z.string(), SwarmStatusSummarySchema),
});
export type SwarmStatusBatchOutput = z.infer<typeof SwarmStatusBatchOutputSchema>;

export const SwarmMessagesPageOutputSchema = z.object({
  messages: z.array(SwarmMessageSchema),
  offset: z.number().int().nonnegative(),
  before: z.number().int().nonnegative(),
  totalMessages: z.number().int().nonnegative(),
});
export type SwarmMessagesPageOutput = z.infer<typeof SwarmMessagesPageOutputSchema>;

export const SwarmRawOutputSchema = z.object({
  members: z.string(),
  board: z.string(),
  plan: z.string(),
  view: z.string(),
});
export type SwarmRawOutput = z.infer<typeof SwarmRawOutputSchema>;

export const SwarmMemberTranscriptEventSchema = z.object({
  memberName: z.string(),
  conversationId: z.string(),
  status: z.string(),
  totalSteps: z.number().int().nonnegative(),
  steps: z.array(TranscriptStepSchema),
  error: z.string().optional(),
});
export type SwarmMemberTranscriptEvent = z.infer<typeof SwarmMemberTranscriptEventSchema>;

export const SwarmFrameImageOutputSchema = z.object({
  dataUrl: z.string().nullable(),
  mimeType: z.string().nullable(),
  error: z.string().optional(),
});
export type SwarmFrameImageOutput = z.infer<typeof SwarmFrameImageOutputSchema>;

export const swarmWatchSub = defineSubscription({
  name: "swarm.watch",
  input: z.object({
    agentId: z.string().min(1),
    tail: z.number().int().positive().max(2000).optional(),
    pollIntervalMs: z.number().int().min(500).max(60_000).optional(),
  }),
  event: SwarmSnapshotSchema,
});

export const swarmStatusBatchRpc = defineRpc({
  name: "swarm.status-batch",
  input: z.object({
    agentIds: z.array(z.string().min(1)),
  }),
  output: SwarmStatusBatchOutputSchema,
});

export const swarmMessagesPageRpc = defineRpc({
  name: "swarm.messages-page",
  input: z.object({
    agentId: z.string().min(1),
    before: z.number().int().nonnegative(),
    limit: z.number().int().positive().max(1000).optional(),
    fromSeq: z.number().int().positive().optional(),
  }),
  output: SwarmMessagesPageOutputSchema,
});

export const swarmRawRpc = defineRpc({
  name: "swarm.raw",
  input: z.object({
    agentId: z.string().min(1),
  }),
  output: SwarmRawOutputSchema,
});

export const swarmMemberTranscriptSub = defineSubscription({
  name: "swarm.member-transcript",
  input: z.object({
    agentId: z.string().min(1),
    memberName: z.string().min(1),
    tail: z.number().int().positive().max(500).optional(),
  }),
  event: SwarmMemberTranscriptEventSchema,
});

export const swarmFrameImageRpc = defineRpc({
  name: "swarm.frame-image",
  input: z.object({
    agentId: z.string().min(1),
    path: z.string().min(1),
  }),
  output: SwarmFrameImageOutputSchema,
});

export function createEmptySwarmSnapshot(conversationId: string | null = null): SwarmSnapshot {
  return {
    hasSwarm: false,
    conversationId,
    swarmId: null,
    member: null,
    title: "",
    etag: conversationId ? `none:${conversationId}` : "none",
    head: 0,
    members: [],
    messages: [],
    messagesOffset: 0,
    totalMessages: 0,
    pinnedMessages: [],
    channels: [],
    edges: [],
    plan: null,
    frames: [],
    view: null,
    narrator: null,
    narratorState: "absent",
    systemAttention: [],
    firstUnreadSeq: null,
    lastPostTime: "",
    activeCount: 0,
    waitingCount: 0,
    killedCount: 0,
  };
}
