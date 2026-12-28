/**
 * `@runko/agent` 子代理人在回路（HITL）三档策略集成测试：
 * - `bubble`：内存窗口内审批 / `ask-user` 冒泡与恢复，以及 `memoryWindow: 0` 超窗挂起 + 跨实例恢复；
 * - `auto-deny`：`tool.approval: "review"`、`tool.approval: () => "review"`、`onApproval: () => "review"` 三条路径严格拒绝且不注册 `ask-user`；
 * - `escalate`：子代理 `ask-user` 上报父代理代答、结清悬空裁决行并清除 `escalation`，含同实例与跨 runtime 实例验证。
 */
import type { RunkoUIMessage, SubagentProgressData, Tool } from "@runko/core";
import { defineTool } from "@runko/core";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type {
  AgentRuntime,
  ApprovalPendingEvent,
  Frame,
  QuestionPendingEvent,
  SubagentLink,
} from "../src/index.js";
import {
  AUTO_DENY_MESSAGE,
  createAgentRuntime,
  memoryPersistence,
} from "../src/index.js";
import { foldMessagesById } from "../src/runtime/subagent-bridge.js";
import { sharedArbitration } from "./helpers/shared-arbitration.js";

type DoStreamArgs = Parameters<MockLanguageModelV4["doStream"]>[0];
type DoStreamResult = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>;

interface ToolCallSpec {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
}

function usageOf(inputTokens = 100, outputTokens = 10) {
  return {
    inputTokens: {
      total: inputTokens,
      noCache: inputTokens,
      cacheRead: undefined,
      cacheWrite: undefined,
    },
    outputTokens: {
      total: outputTokens,
      text: outputTokens,
      reasoning: undefined,
    },
  };
}

function textResult(text: string, inputTokens = 100, outputTokens = 10): DoStreamResult {
  const stopReason: { unified: "stop"; raw: undefined } = { unified: "stop", raw: undefined };
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start", warnings: [] },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: text },
        { type: "text-end", id: "t1" },
        { type: "finish", finishReason: stopReason, usage: usageOf(inputTokens, outputTokens) },
      ],
      initialDelayInMs: null,
      chunkDelayInMs: null,
    }),
  };
}

function toolCallsResult(calls: ToolCallSpec[], inputTokens = 100, outputTokens = 10): DoStreamResult {
  const toolCallsReason: { unified: "tool-calls"; raw: undefined } = { unified: "tool-calls", raw: undefined };
  const chunks = calls.map((call) => ({
    type: "tool-call" as const,
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    input: JSON.stringify(call.input),
  }));
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start", warnings: [] },
        ...chunks,
        { type: "finish", finishReason: toolCallsReason, usage: usageOf(inputTokens, outputTokens) },
      ],
      initialDelayInMs: null,
      chunkDelayInMs: null,
    }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getStringField(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const field = value[key];
  return typeof field === "string" ? field : undefined;
}

function getToolNames(options: DoStreamArgs): string[] {
  return (options.tools ?? []).map((tool) => tool.name);
}

function extractToolOutputs(prompt: DoStreamArgs["prompt"]): { toolCallId: string; toolName: string; value: unknown }[] {
  const outputs: { toolCallId: string; toolName: string; value: unknown }[] = [];
  for (const msg of prompt) {
    if (msg.role !== "tool") {
      continue;
    }
    for (const part of msg.content) {
      if (part.type !== "tool-result") {
        continue;
      }
      const rawOutput = part.output;
      const value =
        isRecord(rawOutput) && "value" in rawOutput
          ? rawOutput.value
          : rawOutput;
      outputs.push({ toolCallId: part.toolCallId, toolName: part.toolName, value });
    }
  }
  return outputs;
}

function extractLastAssistantText(messages: readonly RunkoUIMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role !== "assistant") {
      continue;
    }
    const text = msg.parts
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("")
      .trim();
    if (text.length > 0) {
      return text;
    }
  }
  return undefined;
}

interface ProgressRecord {
  data: SubagentProgressData;
  transient: boolean;
}

function collectProgress(runtime: AgentRuntime, conversationId: string): {
  events: ProgressRecord[];
  stop: () => Promise<void>;
} {
  const events: ProgressRecord[] = [];
  const ac = new AbortController();
  const done = (async () => {
    for await (const frame of runtime.subscribe(conversationId, { follow: "forever", signal: ac.signal })) {
      const f: Frame = frame;
      if (f.kind === "chunk" && f.chunk.type === "data-subagent-progress") {
        events.push({
          data: f.chunk.data,
          transient: f.chunk.transient === true,
        });
      }
    }
  })();
  return {
    events,
    stop: async () => {
      ac.abort();
      await done;
    },
  };
}

async function waitIdle(runtime: AgentRuntime, conversationId: string): Promise<void> {
  await vi.waitFor(async () => {
    const activity = await runtime.getActivity(conversationId);
    expect(activity, `expected "${conversationId}" to become idle`).toMatchObject({ active: false });
  });
}

async function waitParkedOnSubagent(runtime: AgentRuntime, conversationId: string): Promise<void> {
  await vi.waitFor(async () => {
    const activity = await runtime.getActivity(conversationId);
    expect(activity, `expected "${conversationId}" to be parked on subagent`).toEqual({ active: true, local: false });
  });
}

async function waitUntilSuspended(runtime: AgentRuntime, conversationId: string): Promise<RunkoUIMessage> {
  let found: RunkoUIMessage | undefined;
  await vi.waitFor(async () => {
    const folded = foldMessagesById(await runtime.readLedger(conversationId));
    const last = folded.at(-1);
    expect(last?.metadata?.status).toBe("suspended");
    found = last;
  });
  if (found === undefined) {
    throw new Error(`Expected conversation "${conversationId}" to end suspended.`);
  }
  return found;
}

function requireSubagents(persistence: ReturnType<typeof memoryPersistence>) {
  if (persistence.subagents === undefined) {
    throw new Error("Expected memoryPersistence() to provide subagents store.");
  }
  return persistence.subagents;
}

async function waitForSingleChild(runtime: AgentRuntime, parentId: string): Promise<SubagentLink> {
  let child: SubagentLink | undefined;
  await vi.waitFor(async () => {
    const list = await runtime.listSubagents(parentId);
    expect(list).toHaveLength(1);
    child = list[0];
  });
  if (child === undefined) {
    throw new Error(`Expected one subagent for parent "${parentId}".`);
  }
  return child;
}

describe("@runko/agent subagent HITL", () => {
  describe("bubble", () => {
    it("内存窗口内审批冒泡：更新 awaiting-human、父流收瞬态进度、批准后恢复 running 并唤醒父会话", async () => {
      const persistence = memoryPersistence();
      const subagents = requireSubagents(persistence);
      const approvalEvents: ApprovalPendingEvent[] = [];
      const executedTargets: string[] = [];
      let parentStep = 0;
      let childStep = 0;
      let parentSpawnOutput: unknown;

      const deployTool: Tool = defineTool({
        description: "Deploy target environment",
        inputSchema: z.object({ target: z.string() }),
        approval: "review",
        execute: (input) => {
          executedTargets.push(input.target);
          return Promise.resolve({ deployed: input.target });
        },
      });

      const childModel = new MockLanguageModelV4({
        doStream: () => {
          childStep += 1;
          if (childStep === 1) {
            return Promise.resolve(
              toolCallsResult([{ toolCallId: "child-deploy-1", toolName: "deploy", input: { target: "staging" } }]),
            );
          }
          return Promise.resolve(textResult("staging deployed"));
        },
      });

      const parentModel = new MockLanguageModelV4({
        doStream: ({ prompt }) => {
          parentStep += 1;
          if (parentStep === 1) {
            return Promise.resolve(
              toolCallsResult([
                {
                  toolCallId: "parent-spawn-1",
                  toolName: "spawn-agent",
                  input: { agent: "worker", prompt: "deploy staging", mode: "sync" },
                },
              ]),
            );
          }
          parentSpawnOutput = extractToolOutputs(prompt).find((item) => item.toolCallId === "parent-spawn-1")?.value;
          return Promise.resolve(textResult("parent finished: staging deployed"));
        },
      });

      const runtime = createAgentRuntime({
        agent: {
          model: parentModel,
          subagents: [
            {
              name: "worker",
              description: "Deploy worker",
              hitl: "bubble",
              model: childModel,
              tools: { deploy: deployTool },
            },
          ],
        },
        persistence,
        prepareTurn: () => ({ onApproval: (_input, ctx) => (ctx.toolName === "deploy" ? "review" : "allow") }),
        hooks: {
          onApprovalPending: (event) => approvalEvents.push(event),
        },
      });

      const parentId = "parent-bubble-mem";
      const progress = collectProgress(runtime, parentId);
      try {
        await runtime.enqueue(parentId, { text: "run deploy" });
        const child = await waitForSingleChild(runtime, parentId);
        const childId = child.childConversationId;

        await vi.waitFor(async () => {
          expect(approvalEvents).toHaveLength(1);
          expect((await subagents.get(childId))?.status).toBe("awaiting-human");
          expect(progress.events.some((e) => e.data.phase === "awaiting-human")).toBe(true);
        });

        const pendingEvent = approvalEvents[0];
        if (pendingEvent === undefined) {
          throw new Error("Expected approval pending event.");
        }
        expect(pendingEvent.conversationId).toBe(childId);
        expect(pendingEvent.parentConversationId).toBe(parentId);
        expect(pendingEvent.agentName).toBe("worker");
        expect(pendingEvent.toolName).toBe("deploy");

        const awaitingIdx = progress.events.findIndex((e) => e.data.phase === "awaiting-human");
        const awaitingFrame = progress.events[awaitingIdx];
        expect(awaitingFrame).toMatchObject({
          transient: true,
          data: {
            callId: "parent-spawn-1",
            childConversationId: childId,
            agentName: "worker",
            phase: "awaiting-human",
          },
        });
        expect(executedTargets).toEqual([]);

        expect(await runtime.submitDecision(childId, pendingEvent.callId, { outcome: "allow" })).toBe(true);

        await waitIdle(runtime, childId);
        await waitIdle(runtime, parentId);
        await vi.waitFor(() => {
          expect(progress.events.some((e) => e.data.phase === "completed")).toBe(true);
        });

        expect(executedTargets).toEqual(["staging"]);
        const runningIdx = progress.events.findIndex(
          (e, idx) =>
            idx > awaitingIdx &&
            e.transient &&
            e.data.callId === "parent-spawn-1" &&
            e.data.childConversationId === childId &&
            e.data.phase === "running",
        );
        expect(runningIdx).toBeGreaterThan(awaitingIdx);

        expect((await subagents.get(childId))?.status).toBe("completed");
        expect(parentSpawnOutput).toMatchObject({
          agentId: childId,
          agent: "worker",
          status: "completed",
          summary: "staging deployed",
        });
        const parentMessages = foldMessagesById(await runtime.readLedger(parentId));
        expect(extractLastAssistantText(parentMessages)).toBe("parent finished: staging deployed");
      } finally {
        await progress.stop();
      }
    });

    it("超窗挂起 + 跨实例恢复：memoryWindow: 0 下子/父挂起后，全新 runtime2 批准按原参数执行并唤醒父会话", async () => {
      const persistence = memoryPersistence();
      const subagents = requireSubagents(persistence);
      const arb = sharedArbitration();
      const approvalEvents: ApprovalPendingEvent[] = [];
      const executedTargets: string[] = [];
      let parent1Step = 0;
      let child1Step = 0;
      let parent2Step = 0;
      let child2Step = 0;
      let parentSpawnOutput: unknown;

      const makeDeployTool = (): Tool =>
        defineTool({
          description: "Deploy target environment",
          inputSchema: z.object({ target: z.string() }),
          approval: "review",
          execute: (input) => {
            executedTargets.push(input.target);
            return Promise.resolve({ deployed: input.target });
          },
        });

      const childModel1 = new MockLanguageModelV4({
        doStream: () => {
          child1Step += 1;
          return Promise.resolve(
            toolCallsResult([{ toolCallId: "child-deploy-prod", toolName: "deploy", input: { target: "prod" } }]),
          );
        },
      });
      const parentModel1 = new MockLanguageModelV4({
        doStream: () => {
          parent1Step += 1;
          return Promise.resolve(
            toolCallsResult([
              {
                toolCallId: "parent-spawn-prod",
                toolName: "spawn-agent",
                input: { agent: "worker", prompt: "deploy prod", mode: "sync" },
              },
            ]),
          );
        },
      });

      const runtime1 = createAgentRuntime({
        agent: {
          model: parentModel1,
          subagents: [
            {
              name: "worker",
              description: "Deploy worker",
              hitl: "bubble",
              model: childModel1,
              tools: { deploy: makeDeployTool() },
            },
          ],
        },
        persistence,
        arbitration: arb.forNode("node-1"),
        suspend: { memoryWindow: 0 },
        prepareTurn: () => ({ onApproval: (_input, ctx) => (ctx.toolName === "deploy" ? "review" : "allow") }),
        hooks: {
          onApprovalPending: (event) => approvalEvents.push(event),
        },
      });

      const parentId = "parent-bubble-suspend";
      await runtime1.enqueue(parentId, { text: "deploy prod" });
      const child = await waitForSingleChild(runtime1, parentId);
      const childId = child.childConversationId;

      await waitUntilSuspended(runtime1, childId);
      const parentSuspended = await waitUntilSuspended(runtime1, parentId);
      await waitIdle(runtime1, childId);
      await waitParkedOnSubagent(runtime1, parentId);

      expect(parent1Step).toBe(1);
      expect(child1Step).toBe(1);
      expect(parentSuspended.metadata?.suspended?.reason).toBe("awaiting-subagent");
      expect((await subagents.get(childId))?.status).toBe("awaiting-human");
      expect(executedTargets).toEqual([]);
      expect(approvalEvents).toHaveLength(1);
      const pendingApproval = approvalEvents[0];
      if (pendingApproval === undefined) {
        throw new Error("Expected pending approval from runtime1.");
      }
      expect(pendingApproval.timeoutMs).toBe(0);
      expect(pendingApproval.conversationId).toBe(childId);
      expect(pendingApproval.parentConversationId).toBe(parentId);
      expect(pendingApproval.agentName).toBe("worker");

      await runtime1.shutdown();

      const childModel2 = new MockLanguageModelV4({
        doStream: () => {
          child2Step += 1;
          return Promise.resolve(textResult("prod deployed on node-2"));
        },
      });
      const parentModel2 = new MockLanguageModelV4({
        doStream: ({ prompt }) => {
          parent2Step += 1;
          parentSpawnOutput = extractToolOutputs(prompt).find((item) => item.toolCallId === "parent-spawn-prod")?.value;
          return Promise.resolve(textResult("parent resumed and finished"));
        },
      });

      const runtime2 = createAgentRuntime({
        agent: {
          model: parentModel2,
          subagents: [
            {
              name: "worker",
              description: "Deploy worker",
              hitl: "bubble",
              model: childModel2,
              tools: { deploy: makeDeployTool() },
            },
          ],
        },
        persistence,
        arbitration: arb.forNode("node-2"),
        suspend: { memoryWindow: 0 },
        prepareTurn: () => ({ onApproval: (_input, ctx) => (ctx.toolName === "deploy" ? "review" : "allow") }),
      });

      const progress2 = collectProgress(runtime2, parentId);
      try {
        expect(await runtime2.submitDecision(childId, pendingApproval.callId, { outcome: "allow" })).toBe(true);
        await vi.waitFor(() => {
          expect(parent2Step).toBe(1);
        });
        await waitIdle(runtime2, childId);
        await waitIdle(runtime2, parentId);
        await vi.waitFor(() => {
          expect(progress2.events.some((e) => e.data.phase === "completed")).toBe(true);
        });

        expect(child2Step).toBe(1);
        expect(executedTargets).toEqual(["prod"]);
        expect(
          progress2.events.some(
            (e) =>
              e.transient &&
              e.data.callId === "parent-spawn-prod" &&
              e.data.childConversationId === childId &&
              e.data.phase === "running",
          ),
        ).toBe(true);
        expect((await subagents.get(childId))?.status).toBe("completed");
        expect(parentSpawnOutput).toMatchObject({
          agentId: childId,
          agent: "worker",
          status: "completed",
          summary: "prod deployed on node-2",
        });
        const parentMessages = foldMessagesById(await runtime2.readLedger(parentId));
        expect(extractLastAssistantText(parentMessages)).toBe("parent resumed and finished");
      } finally {
        await progress2.stop();
        await runtime2.shutdown();
      }
    });

    it("内存窗口内 ask-user 冒泡：更新 awaiting-human、父流收瞬态进度、回答后恢复 running 并唤醒父会话", async () => {
      const persistence = memoryPersistence();
      const subagents = requireSubagents(persistence);
      const questionEvents: QuestionPendingEvent[] = [];
      let parentStep = 0;
      let childStep = 0;
      let childAnswer: unknown;

      const childModel = new MockLanguageModelV4({
        doStream: ({ prompt }) => {
          childStep += 1;
          if (childStep === 1) {
            return Promise.resolve(
              toolCallsResult([
                {
                  toolCallId: "child-ask-1",
                  toolName: "ask-user",
                  input: { question: "Which region?", options: ["us-east", "eu-west"] },
                },
              ]),
            );
          }
          childAnswer = extractToolOutputs(prompt).find((item) => item.toolCallId === "child-ask-1")?.value;
          return Promise.resolve(textResult("deployed to eu-west"));
        },
      });

      const parentModel = new MockLanguageModelV4({
        doStream: () => {
          parentStep += 1;
          if (parentStep === 1) {
            return Promise.resolve(
              toolCallsResult([
                {
                  toolCallId: "parent-spawn-ask",
                  toolName: "spawn-agent",
                  input: { agent: "worker", prompt: "deploy chosen region", mode: "sync" },
                },
              ]),
            );
          }
          return Promise.resolve(textResult("parent got region result"));
        },
      });

      const runtime = createAgentRuntime({
        agent: {
          model: parentModel,
          subagents: [
            {
              name: "worker",
              description: "Region worker",
              hitl: "bubble",
              model: childModel,
            },
          ],
        },
        persistence,
        prepareTurn: () => ({}),
        hooks: {
          onQuestionPending: (event) => questionEvents.push(event),
        },
      });

      const parentId = "parent-bubble-ask-mem";
      const progress = collectProgress(runtime, parentId);
      try {
        await runtime.enqueue(parentId, { text: "choose region" });
        const child = await waitForSingleChild(runtime, parentId);
        const childId = child.childConversationId;

        await vi.waitFor(async () => {
          expect(questionEvents).toHaveLength(1);
          expect((await subagents.get(childId))?.status).toBe("awaiting-human");
          expect(progress.events.some((e) => e.data.phase === "awaiting-human")).toBe(true);
        });

        const pendingQuestion = questionEvents[0];
        if (pendingQuestion === undefined) {
          throw new Error("Expected question pending event.");
        }
        expect(pendingQuestion.conversationId).toBe(childId);
        expect(pendingQuestion.parentConversationId).toBe(parentId);
        expect(pendingQuestion.agentName).toBe("worker");
        expect(pendingQuestion.question).toBe("Which region?");
        expect(pendingQuestion.options).toEqual(["us-east", "eu-west"]);

        const awaitingIdx = progress.events.findIndex((e) => e.data.phase === "awaiting-human");
        expect(progress.events[awaitingIdx]).toMatchObject({
          transient: true,
          data: {
            callId: "parent-spawn-ask",
            childConversationId: childId,
            agentName: "worker",
            phase: "awaiting-human",
          },
        });

        expect(await runtime.submitAnswer(childId, pendingQuestion.callId, "eu-west")).toBe(true);

        await waitIdle(runtime, childId);
        await waitIdle(runtime, parentId);
        await vi.waitFor(() => {
          expect(progress.events.some((e) => e.data.phase === "completed")).toBe(true);
        });

        expect(childAnswer).toBe("eu-west");
        const runningIdx = progress.events.findIndex(
          (e, idx) =>
            idx > awaitingIdx &&
            e.transient &&
            e.data.callId === "parent-spawn-ask" &&
            e.data.childConversationId === childId &&
            e.data.phase === "running",
        );
        expect(runningIdx).toBeGreaterThan(awaitingIdx);
        expect((await subagents.get(childId))?.status).toBe("completed");
      } finally {
        await progress.stop();
      }
    });

    it("超窗挂起 + 跨实例 ask-user 冒泡恢复：runtime2 提交答案后子继续完成并唤醒父会话", async () => {
      const persistence = memoryPersistence();
      const subagents = requireSubagents(persistence);
      const arb = sharedArbitration();
      const questionEvents: QuestionPendingEvent[] = [];
      let parent2Step = 0;
      let childAnswer: unknown;

      const childModel1 = new MockLanguageModelV4({
        doStream: () =>
          Promise.resolve(
            toolCallsResult([
              {
                toolCallId: "child-ask-suspend",
                toolName: "ask-user",
                input: { question: "Pick env?" },
              },
            ]),
          ),
      });
      const parentModel1 = new MockLanguageModelV4({
        doStream: () =>
          Promise.resolve(
            toolCallsResult([
              {
                toolCallId: "parent-spawn-ask-suspend",
                toolName: "spawn-agent",
                input: { agent: "worker", prompt: "ask env", mode: "sync" },
              },
            ]),
          ),
      });

      const runtime1 = createAgentRuntime({
        agent: {
          model: parentModel1,
          subagents: [{ name: "worker", description: "Ask worker", hitl: "bubble", model: childModel1 }],
        },
        persistence,
        arbitration: arb.forNode("node-1"),
        suspend: { memoryWindow: 0 },
        prepareTurn: () => ({}),
        hooks: { onQuestionPending: (event) => questionEvents.push(event) },
      });

      const parentId = "parent-bubble-ask-suspend";
      await runtime1.enqueue(parentId, { text: "start ask" });
      const child = await waitForSingleChild(runtime1, parentId);
      const childId = child.childConversationId;

      await waitUntilSuspended(runtime1, childId);
      await waitUntilSuspended(runtime1, parentId);
      await waitIdle(runtime1, childId);
      await waitParkedOnSubagent(runtime1, parentId);
      expect((await subagents.get(childId))?.status).toBe("awaiting-human");
      expect(questionEvents).toHaveLength(1);
      await runtime1.shutdown();

      const childModel2 = new MockLanguageModelV4({
        doStream: ({ prompt }) => {
          childAnswer = extractToolOutputs(prompt).find((item) => item.toolCallId === "child-ask-suspend")?.value;
          return Promise.resolve(textResult("env is staging"));
        },
      });
      const parentModel2 = new MockLanguageModelV4({
        doStream: () => {
          parent2Step += 1;
          return Promise.resolve(textResult("parent got env answer"));
        },
      });

      const runtime2 = createAgentRuntime({
        agent: {
          model: parentModel2,
          subagents: [{ name: "worker", description: "Ask worker", hitl: "bubble", model: childModel2 }],
        },
        persistence,
        arbitration: arb.forNode("node-2"),
        suspend: { memoryWindow: 0 },
        prepareTurn: () => ({}),
      });

      try {
        expect(await runtime2.submitAnswer(childId, "child-ask-suspend", "staging")).toBe(true);
        await vi.waitFor(() => {
          expect(parent2Step).toBe(1);
        });
        await waitIdle(runtime2, childId);
        await waitIdle(runtime2, parentId);
        expect(childAnswer).toBe("staging");
        expect((await subagents.get(childId))?.status).toBe("completed");
      } finally {
        await runtime2.shutdown();
      }
    });
  });

  describe("auto-deny", () => {
    it.each([
      { label: 'tool.approval: "review"', mode: "literal" as const },
      { label: 'tool.approval: () => "review"', mode: "fn" as const },
      { label: 'onApproval: () => "review"', mode: "policy" as const },
    ])("严格拒绝路径 ($label)：无 pending 裁决、无 onApprovalPending、不挂起、无 ask-user、回填 AUTO_DENY_MESSAGE", async ({ mode }) => {
      const persistence = memoryPersistence();
      const subagents = requireSubagents(persistence);
      let approvalPendingCount = 0;
      let onApprovalCalled = false;
      let dangerExecuted = false;
      let childSuspended = false;
      let childToolNames: string[] = [];
      let childDenyOutput: unknown;
      let childStep = 0;
      let parentStep = 0;
      let parentSpawnOutput: unknown;

      const dangerTool: Tool = defineTool({
        description: "Dangerous operation",
        inputSchema: z.object({ target: z.string() }),
        ...(mode === "literal" || mode === "policy"
          ? { approval: "review" as const }
          : { approval: () => "review" as const }),
        execute: () => {
          dangerExecuted = true;
          return Promise.resolve({ ok: true });
        },
      });

      const childModel = new MockLanguageModelV4({
        doStream: (options) => {
          childStep += 1;
          if (childStep === 1) {
            childToolNames = getToolNames(options);
            return Promise.resolve(
              toolCallsResult([{ toolCallId: "child-danger-1", toolName: "danger", input: { target: "prod-db" } }]),
            );
          }
          childDenyOutput = extractToolOutputs(options.prompt).find((item) => item.toolCallId === "child-danger-1")?.value;
          return Promise.resolve(textResult("safe fallback finished"));
        },
      });

      const parentModel = new MockLanguageModelV4({
        doStream: ({ prompt }) => {
          parentStep += 1;
          if (parentStep === 1) {
            return Promise.resolve(
              toolCallsResult([
                {
                  toolCallId: "parent-spawn-bg",
                  toolName: "spawn-agent",
                  input: { agent: "bg-worker", prompt: "run task", mode: "sync" },
                },
              ]),
            );
          }
          parentSpawnOutput = extractToolOutputs(prompt).find((item) => item.toolCallId === "parent-spawn-bg")?.value;
          return Promise.resolve(textResult("parent received fallback"));
        },
      });

      const runtime = createAgentRuntime({
        agent: {
          model: parentModel,
          subagents: [
            {
              name: "bg-worker",
              description: "Background auto-deny worker",
              hitl: "auto-deny",
              model: childModel,
              tools: { danger: dangerTool },
            },
          ],
        },
        persistence,
        prepareTurn: () =>
          mode === "policy"
            ? {
                onApproval: (_input, ctx) => {
                  if (ctx.toolName === "danger") {
                    onApprovalCalled = true;
                    return "review";
                  }
                  return "allow";
                },
              }
            : {},
        hooks: {
          onApprovalPending: () => {
            approvalPendingCount += 1;
          },
          onTurnSettled: (event) => {
            if (event.conversationId !== `parent-autodeny-${mode}` && event.status === "suspended") {
              childSuspended = true;
            }
          },
        },
      });

      const parentId = `parent-autodeny-${mode}`;
      await runtime.enqueue(parentId, { text: "background job" });
      const child = await waitForSingleChild(runtime, parentId);
      const childId = child.childConversationId;

      await waitIdle(runtime, childId);
      await waitIdle(runtime, parentId);

      expect(childToolNames).not.toContain("ask-user");
      expect(dangerExecuted).toBe(false);
      expect(approvalPendingCount).toBe(0);
      expect(childSuspended).toBe(false);
      expect(await persistence.decisions.listPending(childId)).toEqual([]);
      expect(await persistence.decisions.get(childId, "child-danger-1")).toBeUndefined();

      const childMessages = foldMessagesById(await runtime.readLedger(childId));
      const deniedPart = childMessages
        .flatMap((msg) => msg.parts)
        .find((part) => part.type === "tool-danger" && part.toolCallId === "child-danger-1");
      expect(deniedPart).toMatchObject({
        state: "output-denied",
        approval: {
          approved: false,
          reason: AUTO_DENY_MESSAGE,
        },
      });
      expect(childDenyOutput).toBe(AUTO_DENY_MESSAGE);
      if (mode === "policy") {
        expect(onApprovalCalled).toBe(true);
      }

      expect((await subagents.get(childId))?.status).toBe("completed");
      expect(parentSpawnOutput).toMatchObject({
        agentId: childId,
        agent: "bg-worker",
        status: "completed",
        summary: "safe fallback finished",
      });
    });
  });

  describe("escalate", () => {
    it("同实例上报父代理代答：写入 escalation 并挂起 awaiting-parent，message-agent 结清裁决并清除 escalation 后继续完成", async () => {
      const persistence = memoryPersistence();
      const subagents = requireSubagents(persistence);
      let parentStep = 0;
      let childStep = 0;
      let childId = "";
      let spawnOutputOnWake: unknown;
      let linkOnWake: SubagentLink | undefined;
      let decisionOnWake: Awaited<ReturnType<typeof persistence.decisions.get>>;
      let childSuspendedReasonOnWake: string | undefined;
      let linkAfterReply: SubagentLink | undefined;
      let decisionAfterReply: Awaited<ReturnType<typeof persistence.decisions.get>>;
      let childReceivedAnswer: unknown;
      let waitOutputOnFinal: unknown;

      const childModel = new MockLanguageModelV4({
        doStream: ({ prompt }) => {
          childStep += 1;
          if (childStep === 1) {
            return Promise.resolve(
              toolCallsResult([
                {
                  toolCallId: "child-q-1",
                  toolName: "ask-user",
                  input: { question: "Use strict mode?", options: ["yes", "no"] },
                },
              ]),
            );
          }
          childReceivedAnswer = extractToolOutputs(prompt).find((item) => item.toolCallId === "child-q-1")?.value;
          return Promise.resolve(textResult("strict mode enabled"));
        },
      });

      const parentModel = new MockLanguageModelV4({
        doStream: async ({ prompt }) => {
          parentStep += 1;
          if (parentStep === 1) {
            return toolCallsResult([
              {
                toolCallId: "parent-spawn-esc",
                toolName: "spawn-agent",
                input: { agent: "helper", prompt: "configure mode", mode: "sync" },
              },
            ]);
          }
          if (parentStep === 2) {
            spawnOutputOnWake = extractToolOutputs(prompt).find((item) => item.toolCallId === "parent-spawn-esc")?.value;
            childId = getStringField(spawnOutputOnWake, "agentId") ?? "";
            linkOnWake = await subagents.get(childId);
            decisionOnWake = await persistence.decisions.get(childId, "child-q-1");
            const childFolded = foldMessagesById(await runtime.readLedger(childId));
            childSuspendedReasonOnWake = childFolded.at(-1)?.metadata?.suspended?.reason;
            return toolCallsResult([
              {
                toolCallId: "parent-msg-1",
                toolName: "message-agent",
                input: { agentId: childId, message: "yes, strict mode" },
              },
            ]);
          }
          if (parentStep === 3) {
            linkAfterReply = await subagents.get(childId);
            decisionAfterReply = await persistence.decisions.get(childId, "child-q-1");
            return toolCallsResult([
              {
                toolCallId: "parent-wait-1",
                toolName: "wait-agent",
                input: { agentIds: [childId] },
              },
            ]);
          }
          waitOutputOnFinal = extractToolOutputs(prompt).find((item) => item.toolCallId === "parent-wait-1")?.value;
          return textResult("parent got: strict mode enabled");
        },
      });

      const runtime = createAgentRuntime({
        agent: {
          model: parentModel,
          subagents: [{ name: "helper", description: "Escalating helper", hitl: "escalate", model: childModel }],
        },
        persistence,
        prepareTurn: () => ({}),
      });

      const parentId = "parent-escalate-mem";
      const progress = collectProgress(runtime, parentId);
      try {
        await runtime.enqueue(parentId, { text: "start helper" });
        await vi.waitFor(() => {
          expect(parentStep).toBe(4);
        });
        await waitIdle(runtime, childId);
        await waitIdle(runtime, parentId);

        expect(linkOnWake?.status).toBe("awaiting-parent");
        expect(linkOnWake?.escalation).toMatchObject({
          childCallId: "child-q-1",
          question: "Use strict mode?",
          options: ["yes", "no"],
        });
        expect(typeof linkOnWake?.escalation?.requestedAt).toBe("number");
        expect(childSuspendedReasonOnWake).toBe("awaiting-parent");
        expect(decisionOnWake).toMatchObject({
          kind: "question",
          toolName: "ask-user",
          payload: "Use strict mode?",
        });
        expect(decisionOnWake?.decidedAt).toBeUndefined();
        expect(spawnOutputOnWake).toMatchObject({
          agentId: childId,
          agent: "helper",
          status: "awaiting-parent",
          escalation: {
            childCallId: "child-q-1",
            question: "Use strict mode?",
            options: ["yes", "no"],
          },
        });

        expect(decisionAfterReply?.outcome).toBe("answered");
        expect(decisionAfterReply?.message).toBe("yes, strict mode");
        expect(typeof decisionAfterReply?.decidedAt).toBe("number");
        expect(linkAfterReply?.escalation).toBeUndefined();
        expect(["running", "completed"]).toContain(linkAfterReply?.status);

        expect(childReceivedAnswer).toBe("yes, strict mode");
        expect((await subagents.get(childId))?.status).toBe("completed");
        expect((await subagents.get(childId))?.escalation).toBeUndefined();

        const awaitingParentIdx = progress.events.findIndex(
          (e) =>
            e.transient &&
            e.data.callId === "parent-spawn-esc" &&
            e.data.childConversationId === childId &&
            e.data.phase === "awaiting-parent",
        );
        const resumedRunningIdx = progress.events.findIndex(
          (e, idx) =>
            idx > awaitingParentIdx &&
            e.transient &&
            e.data.callId === "parent-spawn-esc" &&
            e.data.childConversationId === childId &&
            e.data.phase === "running",
        );
        const completedIdx = progress.events.findIndex(
          (e, idx) =>
            idx > resumedRunningIdx &&
            e.transient &&
            e.data.callId === "parent-spawn-esc" &&
            e.data.childConversationId === childId &&
            e.data.phase === "completed",
        );
        expect(awaitingParentIdx).toBeGreaterThanOrEqual(0);
        expect(resumedRunningIdx).toBeGreaterThan(awaitingParentIdx);
        expect(completedIdx).toBeGreaterThan(resumedRunningIdx);

        expect(waitOutputOnFinal).toMatchObject({
          agents: [
            {
              agentId: childId,
              agent: "helper",
              status: "completed",
              summary: "strict mode enabled",
            },
          ],
        });
      } finally {
        await progress.stop();
      }
    });

    it("跨 runtime 实例下 escalate 代答同样成立", async () => {
      const persistence = memoryPersistence();
      const subagents = requireSubagents(persistence);
      const arb = sharedArbitration();
      let parent1Step = 0;
      let parent2Step = 0;
      let childReceivedAnswer: unknown;
      let waitOutputOnFinal: unknown;

      const childModel1 = new MockLanguageModelV4({
        doStream: () =>
          Promise.resolve(
            toolCallsResult([
              {
                toolCallId: "child-q-cross",
                toolName: "ask-user",
                input: { question: "Pick API version?", options: ["v1", "v2"] },
              },
            ]),
          ),
      });
      const parentModel1 = new MockLanguageModelV4({
        doStream: () => {
          parent1Step += 1;
          if (parent1Step === 1) {
            return Promise.resolve(
              toolCallsResult([
                {
                  toolCallId: "parent-spawn-cross",
                  toolName: "spawn-agent",
                  input: { agent: "helper", prompt: "choose api version", mode: "sync" },
                },
              ]),
            );
          }
          return Promise.resolve(textResult("saw escalation on node-1"));
        },
      });

      const runtime1 = createAgentRuntime({
        agent: {
          model: parentModel1,
          subagents: [{ name: "helper", description: "Escalating helper", hitl: "escalate", model: childModel1 }],
        },
        persistence,
        arbitration: arb.forNode("node-1"),
        suspend: { memoryWindow: 0 },
        prepareTurn: () => ({}),
      });

      const parentId = "parent-escalate-cross";
      await runtime1.enqueue(parentId, { text: "start cross escalate" });
      const child = await waitForSingleChild(runtime1, parentId);
      const childId = child.childConversationId;

      const childSuspended = await waitUntilSuspended(runtime1, childId);
      await vi.waitFor(() => {
        expect(parent1Step).toBe(2);
      });
      await waitIdle(runtime1, childId);
      await waitIdle(runtime1, parentId);

      expect(childSuspended.metadata?.suspended?.reason).toBe("awaiting-parent");
      expect((await subagents.get(childId))?.status).toBe("awaiting-parent");
      expect((await subagents.get(childId))?.escalation).toMatchObject({
        childCallId: "child-q-cross",
        question: "Pick API version?",
        options: ["v1", "v2"],
      });

      await runtime1.shutdown();

      const childModel2 = new MockLanguageModelV4({
        doStream: ({ prompt }) => {
          childReceivedAnswer = extractToolOutputs(prompt).find((item) => item.toolCallId === "child-q-cross")?.value;
          return Promise.resolve(textResult("done with v2"));
        },
      });
      const parentModel2 = new MockLanguageModelV4({
        doStream: ({ prompt }) => {
          parent2Step += 1;
          if (parent2Step === 1) {
            return Promise.resolve(
              toolCallsResult([
                {
                  toolCallId: "parent-msg-cross",
                  toolName: "message-agent",
                  input: { agentId: childId, message: "use v2" },
                },
              ]),
            );
          }
          if (parent2Step === 2) {
            return Promise.resolve(
              toolCallsResult([
                {
                  toolCallId: "parent-wait-cross",
                  toolName: "wait-agent",
                  input: { agentIds: [childId] },
                },
              ]),
            );
          }
          waitOutputOnFinal = extractToolOutputs(prompt).find((item) => item.toolCallId === "parent-wait-cross")?.value;
          return Promise.resolve(textResult("cross-runtime complete"));
        },
      });

      const runtime2 = createAgentRuntime({
        agent: {
          model: parentModel2,
          subagents: [{ name: "helper", description: "Escalating helper", hitl: "escalate", model: childModel2 }],
        },
        persistence,
        arbitration: arb.forNode("node-2"),
        suspend: { memoryWindow: 0 },
        prepareTurn: () => ({}),
      });

      const progress2 = collectProgress(runtime2, parentId);
      try {
        await runtime2.enqueue(parentId, { text: "answer the escalated question" });
        await vi.waitFor(() => {
          expect(parent2Step).toBe(3);
        });
        await waitIdle(runtime2, childId);
        await waitIdle(runtime2, parentId);

        const settledDecision = await persistence.decisions.get(childId, "child-q-cross");
        expect(settledDecision).toMatchObject({
          kind: "question",
          outcome: "answered",
          message: "use v2",
        });
        expect(typeof settledDecision?.decidedAt).toBe("number");
        expect(childReceivedAnswer).toBe("use v2");
        expect((await subagents.get(childId))?.status).toBe("completed");
        expect((await subagents.get(childId))?.escalation).toBeUndefined();
        expect(waitOutputOnFinal).toMatchObject({
          agents: [
            {
              agentId: childId,
              agent: "helper",
              status: "completed",
              summary: "done with v2",
            },
          ],
        });
        expect(
          progress2.events.some(
            (e) =>
              e.transient &&
              e.data.callId === "parent-spawn-cross" &&
              e.data.childConversationId === childId &&
              e.data.phase === "running",
          ),
        ).toBe(true);
        expect(
          progress2.events.some(
            (e) =>
              e.transient &&
              e.data.callId === "parent-spawn-cross" &&
              e.data.childConversationId === childId &&
              e.data.phase === "completed",
          ),
        ).toBe(true);
        const parentMessages = foldMessagesById(await runtime2.readLedger(parentId));
        expect(extractLastAssistantText(parentMessages)).toBe("cross-runtime complete");
      } finally {
        await progress2.stop();
        await runtime2.shutdown();
      }
    });
  });
});
