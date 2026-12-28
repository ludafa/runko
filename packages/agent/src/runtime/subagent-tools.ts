/**
 * 完整档[子代理五件套](../../../../docs/terms.md)（docs/logic/orchestration/tech/subagent.md §4.1）：
 * `spawn-agent` / `message-agent` / `wait-agent` / `stop-agent` / `list-agents`。
 *
 * 完整档一旦启用，五个工具从第 1 轮起全部固定放进 `tools` 列表，运行中严禁增删，
 * 以保住模型服务的[前缀缓存](../../../../docs/terms.md)。
 */
import { randomUUID } from "node:crypto";
import type { DerivedDataCollector, JsonValue, SubagentDefinition, Tool, ToolReturn } from "@runko/core";
import { defineTool, deriveActiveMessages, emitSubagentRef } from "@runko/core";
import { z } from "zod";

import { describeError } from "../logger.js";
import type { SubagentLink, SubagentLinkStore } from "../persistence.js";
import type { EnqueueResult, TurnInput } from "../types.js";
import type { RuntimeContext } from "./context.js";
import type { ActiveTurn } from "./registry.js";
import {
  buildForkedPrefix,
  dedupeIds,
  foldMessagesById,
  formatSubagentSummary,
  isActiveSubagentStatus,
  summaryToJson,
} from "./subagent-bridge.js";

export const FULL_SUBAGENT_TOOL_NAMES = [
  "spawn-agent",
  "message-agent",
  "wait-agent",
  "stop-agent",
  "list-agents",
] as const;

const LOG_SCOPE = "agent:subagent-tools";
const DEFAULT_STOP_REASON = "Stopped by parent agent.";

const spawnAgentInputSchema = z.object({
  agent: z.string().min(1),
  prompt: z.string().min(1),
  mode: z.enum(["sync", "async"]).optional(),
  forkContext: z.boolean().optional(),
});

const messageAgentInputSchema = z.object({
  agentId: z.string().min(1),
  message: z.string().min(1),
});

const waitAgentInputSchema = z.object({
  agentIds: z.array(z.string().min(1)).min(1),
});

const stopAgentInputSchema = z.object({
  agentId: z.string().min(1),
  reason: z.string().optional(),
});

const listAgentsInputSchema = z.object({
  status: z
    .enum(["running", "awaiting-human", "awaiting-parent", "completed", "failed", "aborted"])
    .optional(),
});

interface ToolErrorResult {
  isError: true;
  content: string;
  [key: string]: JsonValue;
}

function errorResult(content: string): ToolErrorResult {
  return { isError: true, content };
}

function emitLinkRef(derivedData: DerivedDataCollector, callId: string, link: SubagentLink): void {
  const durationMs = link.settledAt !== undefined ? Math.max(0, link.settledAt - link.createdAt) : undefined;
  emitSubagentRef(derivedData, {
    callId,
    childConversationId: link.childConversationId,
    agentName: link.agentName,
    status: link.status,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(link.usage !== undefined ? { usage: link.usage } : {}),
  });
}

export interface CreateSubagentToolSuiteOptions {
  ctx: RuntimeContext;
  turn: ActiveTurn;
  store: SubagentLinkStore;
  subagents: readonly SubagentDefinition[];
  depth: number;
  maxDepth: number;
  maxConcurrent: number;
  rootConversationId: string;
  derivedData: DerivedDataCollector;
  enqueueChild: (conversationId: string, input: TurnInput) => Promise<EnqueueResult>;
}

/** 构造完整档子代理五件套（按工具名映射，供 `buildAgentDefinition` 固定装配）。 */
export function createSubagentToolSuite(opts: CreateSubagentToolSuiteOptions): Record<string, Tool> {
  const { ctx, turn, store, depth, maxDepth, maxConcurrent, rootConversationId, derivedData } = opts;
  const conversationId = turn.conversationId;
  const parentUserId = turn.input.userId;
  const byName = new Map(opts.subagents.map((def) => [def.name, def]));
  const availableNames = [...byName.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const spawnAgent = defineTool({
    description:
      "Spawn an isolated child conversation for a subagent listed in <available_subagents>. " +
      'Use mode "sync" (default) to wait for its concise summary, or "async" to launch it in the background and receive its agentId immediately. ' +
      "Set forkContext to true only when the task depends heavily on prior conversation details.",
    inputSchema: spawnAgentInputSchema,
    concurrentSafe: true,
    managedTimeout: true,
    execute: async (input, toolCtx): Promise<ToolReturn> => {
      turn.consecutiveListAgentCalls = 0;

      if (depth >= maxDepth) {
        return errorResult(
          `Cannot spawn subagent "${input.agent}": nesting depth limit reached (${String(depth)}/${String(maxDepth)}).`,
        );
      }

      const definition = byName.get(input.agent);
      if (definition === undefined) {
        const listed = availableNames.join(", ") || "(none available)";
        return errorResult(`Unknown subagent "${input.agent}". Available subagents: ${listed}.`);
      }

      const childConversationId = randomUUID();
      const createdAt = Date.now();
      const link: SubagentLink = {
        childConversationId,
        parentConversationId: conversationId,
        rootConversationId,
        parentCallId: toolCtx.callId,
        agentName: definition.name,
        depth: depth + 1,
        status: "running",
        createdAt,
      };

      const slot = await ctx.subagents.withRootSpawnLock(rootConversationId, async () => {
        const activeCount = await store.countActiveByRoot(rootConversationId);
        if (activeCount >= maxConcurrent) {
          return { created: false as const, activeCount };
        }
        await store.create(link);
        return { created: true as const, activeCount };
      });
      if (!slot.created) {
        return errorResult(
          `Cannot spawn subagent "${input.agent}": concurrent subagent limit reached (${String(slot.activeCount)}/${String(maxConcurrent)}). ` +
            "Call wait-agent or stop-agent before spawning another subagent.",
        );
      }

      ctx.subagents.retainParentFsForChild(conversationId, childConversationId);
      ctx.subagents.rememberRole(childConversationId, {
        workspaceMode: definition.workspaceMode ?? "inherit",
        hitl: definition.hitl ?? "bubble",
      });

      const useForkContext = input.forkContext ?? definition.forkContext === true;
      if (useForkContext) {
        try {
          const entries = await ctx.persistence.ledger.read(conversationId);
          const folded = foldMessagesById(entries).filter((msg) => msg.parts.length > 0);
          const active = deriveActiveMessages(folded);
          ctx.subagents.stageForkedPrefix(childConversationId, buildForkedPrefix(active));
        } catch (error) {
          ctx.subagents.releaseParentFsForChild(childConversationId);
          ctx.subagents.forgetRole(childConversationId);
          const message = `Failed to snapshot parent context for forkContext: ${describeError(error)}`;
          await store.updateStatus(childConversationId, {
            status: "failed",
            escalation: undefined,
            summary: message,
            settledAt: Date.now(),
          });
          return errorResult(message);
        }
      }

      ctx.subagents.publishProgress(conversationId, {
        callId: toolCtx.callId,
        childConversationId,
        agentName: definition.name,
        phase: "started",
        text: `Started subagent "${definition.name}".`,
      });
      emitLinkRef(derivedData, toolCtx.callId, link);

      const childInput: TurnInput = {
        text: input.prompt,
        ...(parentUserId !== undefined ? { userId: parentUserId } : {}),
      };
      try {
        await ctx.subagentDispatcher.launchChild(link, childInput);
      } catch (error) {
        ctx.subagents.takeForkedPrefix(childConversationId);
        ctx.subagents.releaseParentFsForChild(childConversationId);
        ctx.subagents.forgetRole(childConversationId);
        const message = `Failed to launch subagent "${definition.name}": ${describeError(error)}`;
        await store.updateStatus(childConversationId, {
          status: "failed",
          escalation: undefined,
          summary: message,
          settledAt: Date.now(),
        });
        ctx.subagents.publishProgress(conversationId, {
          callId: toolCtx.callId,
          childConversationId,
          agentName: definition.name,
          phase: "failed",
          text: message,
        });
        return errorResult(message);
      }

      if (input.mode === "async") {
        return {
          agentId: childConversationId,
          agent: definition.name,
          status: "running",
        };
      }

      const waited = await ctx.subagents.waitForSubagents(turn, [childConversationId]);
      if (waited.outcome === "aborted") {
        return {
          agentId: childConversationId,
          agent: definition.name,
          status: "aborted",
          summary: "Parent turn was aborted while waiting for the subagent.",
        };
      }
      if (waited.outcome === "suspended") {
        return toolCtx.suspend("awaiting-subagent");
      }
      const settledLink = waited.links[0] ?? link;
      emitLinkRef(derivedData, toolCtx.callId, settledLink);
      return summaryToJson(formatSubagentSummary(settledLink));
    },
  });

  const messageAgent = defineTool({
    description:
      "Send a follow-up message or correction to an existing subagent you spawned, reusing its full conversation context.",
    inputSchema: messageAgentInputSchema,
    execute: async (input, toolCtx): Promise<ToolReturn> => {
      turn.consecutiveListAgentCalls = 0;

      const link = await store.get(input.agentId);
      if (link === undefined || link.parentConversationId !== conversationId) {
        return errorResult(`Subagent "${input.agentId}" does not belong to this conversation.`);
      }

      const prevStatus = link.status;
      ctx.subagents.retainParentFsForChild(conversationId, link.childConversationId);

      // `escalate` 挂起态禁止走普通 enqueue（悬空调用后接 user 消息会 400），必须结算裁决行并唤醒恢复轮。
      if (prevStatus === "awaiting-parent" && link.escalation !== undefined) {
        const escalation = link.escalation;
        const existing = await ctx.persistence.decisions.get(link.childConversationId, escalation.childCallId);
        if (existing !== undefined && existing.kind !== "question") {
          return errorResult(
            `Cannot answer escalated question for subagent "${input.agentId}": conflicting decision record kind "${existing.kind}".`,
          );
        }
        if (existing === undefined) {
          const recorded = await ctx.persistence.decisions.record({
            conversationId: link.childConversationId,
            toolCallId: escalation.childCallId,
            kind: "question",
            toolName: "ask-user",
            payload: escalation.question,
            requestedAt: escalation.requestedAt,
          });
          if (!recorded.ok) {
            return errorResult(`Could not record answer for escalated question on subagent "${input.agentId}".`);
          }
        }
        if (existing?.decidedAt === undefined) {
          const settled = await ctx.persistence.decisions.settle(link.childConversationId, escalation.childCallId, {
            outcome: "answered",
            message: input.message,
            ...(parentUserId !== undefined ? { decidedBy: parentUserId } : {}),
            decidedAt: Date.now(),
          });
          if (!settled) {
            const recheck = await ctx.persistence.decisions.get(link.childConversationId, escalation.childCallId);
            if (recheck?.decidedAt === undefined) {
              return errorResult(
                `Could not settle escalated question "${escalation.childCallId}" on subagent "${input.agentId}".`,
              );
            }
          }
        }

        const updated = await store.updateStatus(link.childConversationId, {
          status: "running",
          escalation: undefined,
        });
        if (!updated) {
          return errorResult(`Subagent "${input.agentId}" no longer exists.`);
        }

        ctx.subagents.publishProgress(conversationId, {
          callId: link.parentCallId,
          childConversationId: link.childConversationId,
          agentName: link.agentName,
          phase: "running",
          text: "Received parent reply to escalated question.",
        });

        await ctx.advanceChild(link.childConversationId).catch((error: unknown) => {
          ctx.logger.warn(LOG_SCOPE, "failed to wake subagent after answering escalation", {
            parentConversationId: conversationId,
            childConversationId: link.childConversationId,
            error: describeError(error),
          });
        });

        return {
          agentId: link.childConversationId,
          agent: link.agentName,
          status: "running",
          mode: "resumed",
        };
      }

      await store.updateStatus(link.childConversationId, {
        status: "running",
      });

      const result = await opts.enqueueChild(link.childConversationId, {
        text: input.message,
        ...(parentUserId !== undefined ? { userId: parentUserId } : {}),
      });
      if (result.mode === "rejected") {
        await store.updateStatus(link.childConversationId, {
          status: prevStatus,
        });
        return errorResult(`Could not send message to subagent "${input.agentId}": ${result.message}`);
      }

      ctx.subagents.publishProgress(conversationId, {
        callId: toolCtx.callId,
        childConversationId: link.childConversationId,
        agentName: link.agentName,
        phase: "running",
        text: "Received follow-up message.",
      });

      return {
        agentId: link.childConversationId,
        agent: link.agentName,
        status: "running",
        mode: result.mode,
      };
    },
  });

  const waitAgent = defineTool({
    description:
      "Wait for one or more subagents you spawned to finish (or escalate a question back to you). " +
      "Always use wait-agent instead of polling list-agents.",
    inputSchema: waitAgentInputSchema,
    managedTimeout: true,
    execute: async (input, toolCtx): Promise<ToolReturn> => {
      turn.consecutiveListAgentCalls = 0;

      const uniqueIds = dedupeIds(input.agentIds);
      const fetched = await store.getMany(uniqueIds);
      const byId = new Map(fetched.map((link) => [link.childConversationId, link]));
      const invalidIds: string[] = [];
      for (const id of uniqueIds) {
        const link = byId.get(id);
        if (link === undefined || link.parentConversationId !== conversationId) {
          invalidIds.push(id);
        }
      }
      if (invalidIds.length > 0) {
        return errorResult(
          `Unknown or unauthorized subagent ID(s): ${invalidIds.join(", ")}. You can only wait for subagents spawned by this conversation.`,
        );
      }

      const waited = await ctx.subagents.waitForSubagents(turn, uniqueIds);
      if (waited.outcome === "aborted") {
        return {
          status: "aborted",
          summary: "Parent turn was aborted while waiting for subagents.",
        };
      }
      if (waited.outcome === "suspended") {
        return toolCtx.suspend("awaiting-subagent");
      }
      for (const link of waited.links) {
        emitLinkRef(derivedData, toolCtx.callId, link);
      }
      return {
        agents: waited.links.map((link) => summaryToJson(formatSubagentSummary(link))),
      };
    },
  });

  const stopAgent = defineTool({
    description:
      "Stop one active subagent you spawned, or pass \"all\" to stop all active subagents. " +
      "This tool only stops subagents you spawned — it cannot stop yourself.",
    inputSchema: stopAgentInputSchema,
    execute: async (input): Promise<ToolReturn> => {
      turn.consecutiveListAgentCalls = 0;

      if (input.agentId === conversationId) {
        return errorResult(
          `Cannot stop yourself ("${conversationId}"). stop-agent only stops subagents spawned by this conversation.`,
        );
      }

      const stopReason = input.reason ?? DEFAULT_STOP_REASON;
      if (input.agentId === "all") {
        const active = await store.listActiveByParent(conversationId);
        await ctx.subagents.stopChildren(conversationId, stopReason);
        return {
          stopped: active.map((link) => ({
            agentId: link.childConversationId,
            agent: link.agentName,
            status: "aborted",
          })),
          count: active.length,
        };
      }

      const link = await store.get(input.agentId);
      if (link === undefined || link.parentConversationId !== conversationId) {
        return errorResult(`Subagent "${input.agentId}" does not belong to this conversation.`);
      }
      if (!isActiveSubagentStatus(link.status)) {
        return {
          agentId: link.childConversationId,
          agent: link.agentName,
          status: link.status,
          alreadySettled: true,
        };
      }

      await ctx.subagents.stopSingleChild(link, stopReason);
      return {
        agentId: link.childConversationId,
        agent: link.agentName,
        status: "aborted",
      };
    },
  });

  const listAgents = defineTool({
    description:
      "List subagents spawned by this conversation along with their IDs, roles, statuses, and concise summaries. " +
      "Do NOT poll this tool to wait for running subagents — call wait-agent instead.",
    inputSchema: listAgentsInputSchema,
    readOnly: true,
    execute: async (input): Promise<ToolReturn> => {
      const all = await store.listByParent(conversationId);
      turn.consecutiveListAgentCalls += 1;

      const active = all.filter((link) => isActiveSubagentStatus(link.status));
      const allActiveRunning = active.length > 0 && active.every((link) => link.status === "running");
      const shouldHint = allActiveRunning && turn.consecutiveListAgentCalls >= 2;

      const filtered = input.status === undefined ? all : all.filter((link) => link.status === input.status);
      return {
        agents: filtered.map((link) => summaryToJson(formatSubagentSummary(link))),
        ...(shouldHint
          ? { hint: "All active subagents are still running. Call wait-agent instead of polling list-agents." }
          : {}),
      };
    },
  });

  return {
    "spawn-agent": spawnAgent,
    "message-agent": messageAgent,
    "wait-agent": waitAgent,
    "stop-agent": stopAgent,
    "list-agents": listAgents,
  };
}
