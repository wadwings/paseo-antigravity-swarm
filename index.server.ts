import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  swarmFrameImageRpc,
  swarmMemberTranscriptSub,
  swarmMessagesPageRpc,
  swarmRawRpc,
  swarmStatusBatchRpc,
  swarmWatchSub,
  type SwarmStatusSummary,
} from "./shared/contracts";
import { SWARM_SETTINGS } from "./shared/settings";
import { resolveAgentInfo, resolveSwarmByConversationId } from "./server/agy-resolve";
import {
  readBrainImage,
  readMessagesPage,
  readRawSwarmFiles,
  readSwarmStatusSummary,
} from "./server/swarm-engine";
import { watchMemberTranscript, watchSwarm } from "./server/watchers";

const EMPTY_STATUS_SUMMARY: SwarmStatusSummary = {
  hasSwarm: false,
  title: "",
  activeCount: 0,
  waitingCount: 0,
  killedCount: 0,
  attentionCount: 0,
  head: 0,
  member: null,
};

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(SWARM_SETTINGS);

  server.handle(swarmWatchSub, (input, context) => {
    watchSwarm(
      context.paseo,
      input.agentId,
      { tail: input.tail, pollIntervalMs: input.pollIntervalMs },
      context,
      settings,
    );
  });

  server.handle(swarmStatusBatchRpc, async (input, { paseo }) => {
    const uniqueIds = [...new Set(input.agentIds)];
    const byAgentId: Record<string, SwarmStatusSummary> = {};

    await Promise.all(
      uniqueIds.map(async (agentId) => {
        try {
          const { conversationId, title } = await resolveAgentInfo(paseo, agentId);
          if (!conversationId) {
            byAgentId[agentId] = { ...EMPTY_STATUS_SUMMARY };
            return;
          }
          const resolved = resolveSwarmByConversationId(conversationId);
          if (!resolved) {
            byAgentId[agentId] = { ...EMPTY_STATUS_SUMMARY };
            return;
          }
          byAgentId[agentId] = readSwarmStatusSummary(
            resolved.appData,
            resolved.swarmId,
            resolved.member,
            title,
          );
        } catch {
          byAgentId[agentId] = { ...EMPTY_STATUS_SUMMARY };
        }
      }),
    );

    return { byAgentId };
  });

  server.handle(swarmMessagesPageRpc, async (input, { paseo }) => {
    const { conversationId } = await resolveAgentInfo(paseo, input.agentId);
    if (!conversationId) {
      return { messages: [], offset: 0, before: 0, totalMessages: 0 };
    }
    const resolved = resolveSwarmByConversationId(conversationId);
    if (!resolved) {
      return { messages: [], offset: 0, before: 0, totalMessages: 0 };
    }
    return readMessagesPage(resolved.appData, resolved.swarmId, {
      before: input.before,
      limit: input.limit,
      fromSeq: input.fromSeq,
    });
  });

  server.handle(swarmRawRpc, async (input, { paseo }) => {
    const { conversationId } = await resolveAgentInfo(paseo, input.agentId);
    if (!conversationId) {
      return { members: "", board: "", plan: "", view: "" };
    }
    const resolved = resolveSwarmByConversationId(conversationId);
    if (!resolved) {
      return { members: "", board: "", plan: "", view: "" };
    }
    return readRawSwarmFiles(resolved.appData, resolved.swarmId);
  });

  server.handle(swarmMemberTranscriptSub, (input, context) => {
    watchMemberTranscript(
      context.paseo,
      input.agentId,
      input.memberName,
      { tail: input.tail },
      context,
    );
  });

  server.handle(swarmFrameImageRpc, async (input, { paseo }) => {
    const { conversationId } = await resolveAgentInfo(paseo, input.agentId);
    if (!conversationId) {
      return {
        dataUrl: null,
        mimeType: null,
        error: "Agent is not an Antigravity conversation",
      };
    }
    const resolved = resolveSwarmByConversationId(conversationId);
    if (!resolved) {
      return {
        dataUrl: null,
        mimeType: null,
        error: "No active swarm for agent",
      };
    }
    return readBrainImage(resolved.appData, input.path);
  });

  return () => {};
}
