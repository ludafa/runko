/**
 * 轻档子代理单测与集成测试（docs/logic/orchestration/tech/subagent.md §3）：
 * 覆盖 `<available_subagents>` 稳定排序、上下文隔离、并发扇出与 `AsyncLocalStorage`
 * 派生数据隔离、`managedTimeout` 豁免、`data-subagent-progress` / `data-subagent-ref`
 * 流与落盘语义、`subagentUsage` 独立归集、`forkContext` 只读前缀与深度/并发护栏。
 */
import { describe, expect, it } from "vitest";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import { defineAgent } from "../src/agent.js";
import { createDerivedDataCollector } from "../src/runtime.js";
import { createSession } from "../src/session.js";
import { buildAvailableSubagentsBlock, createSyncSpawnAgentTool, defineSubagent } from "../src/subagent.js";
import type { RunkoChunk, RunkoUIMessage } from "../src/state.js";
import type { Tool } from "../src/types.js";
import {
  allToolParts,
  chunksOfType,
  drainTurn,
  fileChangeParts,
  lastAssistantMessage,
  subagentRefParts,
} from "./helpers/runko-chunks.js";

function makeUsage(input: number, output: number, cacheRead?: number) {
  return {
    inputTokens: { total: input, noCache: input - (cacheRead ?? 0), cacheRead, cacheWrite: undefined },
    outputTokens: { total: output, text: output, reasoning: undefined },
  };
}

function stopStream(text: string, inputTokens = 10, outputTokens = 5, cacheRead?: number) {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start" as const, warnings: [] },
        { type: "text-start" as const, id: "t1" },
        { type: "text-delta" as const, id: "t1", delta: text },
        { type: "text-end" as const, id: "t1" },
        {
          type: "finish" as const,
          finishReason: { unified: "stop" as const, raw: undefined },
          usage: makeUsage(inputTokens, outputTokens, cacheRead),
        },
      ],
      initialDelayInMs: null,
      chunkDelayInMs: null,
    }),
  };
}

interface PlannedToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

function toolCallsStream(calls: PlannedToolCall[], inputTokens = 10, outputTokens = 5) {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start" as const, warnings: [] },
        ...calls.map((call) => ({
          type: "tool-call" as const,
          toolCallId: call.id,
          toolName: call.name,
          input: JSON.stringify(call.input),
        })),
        {
          type: "finish" as const,
          finishReason: { unified: "tool-calls" as const, raw: undefined },
          usage: makeUsage(inputTokens, outputTokens),
        },
      ],
      initialDelayInMs: null,
      chunkDelayInMs: null,
    }),
  };
}

function toolNamesOf(call: MockLanguageModelV4["doStreamCalls"][number] | undefined): string[] {
  return (call?.tools ?? []).map((tool) => tool.name);
}

function systemContentOf(call: MockLanguageModelV4["doStreamCalls"][number] | undefined): string | undefined {
  const first = call?.prompt[0];
  if (first?.role === "system") {
    return first.content;
  }
  return undefined;
}

function promptText(call: MockLanguageModelV4["doStreamCalls"][number] | undefined): string {
  return JSON.stringify(call?.prompt ?? []);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolveFn: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    resolveFn = resolve;
  });
  return { promise, resolve: resolveFn };
}

function withTimeout(promise: Promise<void>, ms: number, label: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out after ${ms}ms waiting for ${label}`));
    }, ms);
    promise.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

describe("buildAvailableSubagentsBlock", () => {
  it("returns undefined for an empty list", () => {
    expect(buildAvailableSubagentsBlock([])).toBeUndefined();
  });

  it("sorts subagents by name ascending for byte-stable prompt caching", () => {
    const alpha = defineSubagent({ name: "alpha", description: "first role" });
    const mid = defineSubagent({ name: "mid", description: "second role" });
    const zeta = defineSubagent({ name: "zeta", description: "third role" });

    const expected = [
      "<available_subagents>",
      "alpha: first role",
      "mid: second role",
      "zeta: third role",
      "</available_subagents>",
    ].join("\n");

    expect(buildAvailableSubagentsBlock([zeta, alpha, mid])).toBe(expected);
    expect(buildAvailableSubagentsBlock([mid, zeta, alpha])).toBe(expected);
  });
});

describe("subagents disabled by default", () => {
  it("omits spawn-agent tool and <available_subagents> when subagents is unset or empty", async () => {
    for (const subagents of [undefined, []]) {
      const model = new MockLanguageModelV4({
        doStream: [
          toolCallsStream([{ id: "call_spawn", name: "spawn-agent", input: { agent: "helper", prompt: "hi" } }]),
          stopStream("fallback"),
        ],
      });
      const agent = defineAgent({
        model,
        instructions: "Base prompt.",
        ...(subagents === undefined ? {} : { subagents }),
      });
      const session = createSession(agent);
      const { chunks } = await drainTurn(session.stream("hello"));

      expect(toolNamesOf(model.doStreamCalls[0])).not.toContain("spawn-agent");
      expect(systemContentOf(model.doStreamCalls[0])).toBe("Base prompt.");
      expect(chunksOfType(chunks, "tool-input-available")).toHaveLength(0);
      const settled = allToolParts(session.toJSON().messages);
      expect(settled[0]).toMatchObject({ state: "output-error" });
      expect(settled[0]?.errorText).toContain("spawn-agent");
    }
  });
});

describe("sync spawn-agent isolation and observability", () => {
  it("isolates child context from parent history and returns only concise summary metadata to parent", async () => {
    const childHelper: Tool = {
      description: "child-only internal helper",
      inputSchema: z.object({ note: z.string() }),
      execute: () => "CHILD_INTERMEDIATE_SECRET",
    };
    const childModel = new MockLanguageModelV4({
      doStream: [
        toolCallsStream([{ id: "child_call_1", name: "child_helper", input: { note: "step1" } }], 20, 8),
        stopStream("Child final summary.", 30, 12),
      ],
    });
    const researcher = defineSubagent({
      name: "researcher",
      description: "Investigates questions in isolation",
      instructions: "You are a focused researcher.",
      model: childModel,
      tools: { child_helper: childHelper },
    });

    const parentModel = new MockLanguageModelV4({
      doStream: [
        stopStream("Acknowledged secret.", 10, 5),
        toolCallsStream([{ id: "parent_spawn_1", name: "spawn-agent", input: { agent: "researcher", prompt: "Inspect X" } }], 15, 6),
        stopStream("All done.", 12, 4),
      ],
    });
    const session = createSession(
      defineAgent({ model: parentModel, subagents: [researcher] }),
    );

    await session.send("PARENT_SECRET_CONTEXT");
    await drainTurn(session.stream("Delegate X"));

    const childFirstPrompt = promptText(childModel.doStreamCalls[0]);
    expect(childFirstPrompt).toContain("You are a focused researcher.");
    expect(childFirstPrompt).toContain("Inspect X");
    expect(childFirstPrompt).not.toContain("PARENT_SECRET_CONTEXT");
    expect(childFirstPrompt).not.toContain("Acknowledged secret.");

    const parentMessages = session.toJSON().messages;
    const parentTools = allToolParts(parentMessages);
    expect(parentTools.map((part) => part.type)).toEqual(["tool-spawn-agent"]);
    const spawnOutput = parentTools[0]?.output;
    expect(isRecord(spawnOutput)).toBe(true);
    if (!isRecord(spawnOutput)) {return;}

    expect(Object.keys(spawnOutput).sort()).toEqual([
      "agent",
      "agentId",
      "durationMs",
      "status",
      "summary",
      "usage",
    ]);
    expect(spawnOutput.agent).toBe("researcher");
    expect(spawnOutput.status).toBe("completed");
    expect(spawnOutput.summary).toBe("Child final summary.");
    expect(typeof spawnOutput.agentId).toBe("string");
    expect(typeof spawnOutput.durationMs).toBe("number");
    expect(spawnOutput.usage).toEqual({ inputTokens: 50, outputTokens: 20, totalTokens: 70 });

    const serializedParentLedger = JSON.stringify(parentMessages);
    expect(serializedParentLedger).not.toContain("CHILD_INTERMEDIATE_SECRET");
    expect(serializedParentLedger).not.toContain("child_helper");
  });

  it("executes two spawn-agent calls concurrently in one step and isolates derivedData via AsyncLocalStorage", async () => {
    let activeChildren = 0;
    let maxActiveChildren = 0;
    let enteredChildren = 0;
    const bothChildrenEntered = createDeferred();

    const makeBarrierChildModel = (label: string) =>
      new MockLanguageModelV4({
        doStream: async () => {
          activeChildren += 1;
          enteredChildren += 1;
          if (activeChildren > maxActiveChildren) {maxActiveChildren = activeChildren;}
          if (enteredChildren === 2) {bothChildrenEntered.resolve();}
          await withTimeout(bothChildrenEntered.promise, 500, "both subagents to enter concurrently");
          activeChildren -= 1;
          return stopStream(`result-${label}`, 20, 10);
        },
      });

    const workerA = defineSubagent({ name: "worker-a", description: "first", model: makeBarrierChildModel("a") });
    const workerB = defineSubagent({ name: "worker-b", description: "second", model: makeBarrierChildModel("b") });

    const spawnParentModel = new MockLanguageModelV4({
      doStream: [
        toolCallsStream([
          { id: "spawn_a", name: "spawn-agent", input: { agent: "worker-a", prompt: "do a" } },
          { id: "spawn_b", name: "spawn-agent", input: { agent: "worker-b", prompt: "do b" } },
        ]),
        stopStream("both finished"),
      ],
    });
    const spawnSession = createSession(defineAgent({ model: spawnParentModel, subagents: [workerA, workerB] }));
    await drainTurn(spawnSession.stream("fan out"));

    expect(maxActiveChildren).toBe(2);
    const spawnParts = allToolParts(spawnSession.toJSON().messages);
    expect(spawnParts).toHaveLength(2);
    expect(spawnParts.map((part) => part.state)).toEqual(["output-available", "output-available"]);

    const derivedData = createDerivedDataCollector();
    let activeWriters = 0;
    let maxActiveWriters = 0;
    let writersRecorded = 0;
    const bothWritersRecorded = createDeferred();

    const makeWriterTool = (filePath: string): Tool => ({
      description: `records ${filePath}`,
      inputSchema: z.object({}),
      concurrentSafe: true,
      execute: async () => {
        activeWriters += 1;
        if (activeWriters > maxActiveWriters) {maxActiveWriters = activeWriters;}
        derivedData.recordFileChange({ path: filePath, kind: "add" });
        writersRecorded += 1;
        if (writersRecorded === 2) {bothWritersRecorded.resolve();}
        await withTimeout(bothWritersRecorded.promise, 500, "both concurrent writers to record changes");
        activeWriters -= 1;
        return `wrote ${filePath}`;
      },
    });

    const writerModel = new MockLanguageModelV4({
      doStream: [
        toolCallsStream([
          { id: "write_a", name: "writer_a", input: {} },
          { id: "write_b", name: "writer_b", input: {} },
        ]),
        stopStream("writes done"),
      ],
    });
    const writerSession = createSession(
      defineAgent({
        model: writerModel,
        tools: {
          writer_a: makeWriterTool("/a.txt"),
          writer_b: makeWriterTool("/b.txt"),
        },
      }),
      { derivedData },
    );

    await drainTurn(writerSession.stream("write concurrently"));
    expect(maxActiveWriters).toBe(2);

    const allChanges = writerSession.toJSON().messages.flatMap(fileChangeParts);
    const changesById = new Map(allChanges.map((part) => [part.id, part.data.changes]));
    expect(changesById.get("file-change-write_a")).toEqual([{ path: "/a.txt", kind: "add" }]);
    expect(changesById.get("file-change-write_b")).toEqual([{ path: "/b.txt", kind: "add" }]);
  });

  it("exempts managedTimeout spawn-agent from SessionOptions.toolTimeoutMs while regular tools still time out", async () => {
    let childAborted = false;
    const waitWithAbort = (ms: number, signal: AbortSignal | undefined): Promise<void> =>
      new Promise((resolve, reject) => {
        if (signal?.aborted === true) {
          reject(new Error("aborted"));
          return;
        }
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new Error("aborted"));
          },
          { once: true },
        );
      });

    const slowChildModel = new MockLanguageModelV4({
      doStream: async ({ abortSignal }) => {
        abortSignal?.addEventListener(
          "abort",
          () => {
            childAborted = true;
          },
          { once: true },
        );
        await waitWithAbort(80, abortSignal);
        return stopStream("slow child ok");
      },
    });
    const slowSubagent = defineSubagent({
      name: "slow-worker",
      description: "takes longer than toolTimeoutMs",
      model: slowChildModel,
    });
    const slowRegularTool: Tool = {
      description: "regular slow tool without managedTimeout",
      inputSchema: z.object({}),
      execute: async (_input, ctx) => {
        await waitWithAbort(80, ctx.abortSignal);
        return "should timeout";
      },
    };

    const parentModel = new MockLanguageModelV4({
      doStream: [
        toolCallsStream([{ id: "call_sub", name: "spawn-agent", input: { agent: "slow-worker", prompt: "take time" } }]),
        toolCallsStream([{ id: "call_reg", name: "slow_regular", input: {} }]),
        stopStream("done"),
      ],
    });
    const session = createSession(
      defineAgent({
        model: parentModel,
        subagents: [slowSubagent],
        tools: { slow_regular: slowRegularTool },
      }),
      { toolTimeoutMs: 25 },
    );

    await drainTurn(session.stream("run both"));
    expect(childAborted).toBe(false);
    const parts = allToolParts(session.toJSON().messages);
    expect(parts[0]).toMatchObject({
      type: "tool-spawn-agent",
      state: "output-available",
      output: expect.objectContaining({ status: "completed", summary: "slow child ok" }),
    });
    expect(parts[1]).toMatchObject({
      type: "tool-slow_regular",
      state: "output-error",
    });
    expect(parts[1]?.errorText).toContain("exceeded the maximum execution time");
  });

  it("streams transient data-subagent-progress (never persisted) and upserts persistent data-subagent-ref by childConversationId", async () => {
    const childTool: Tool = {
      description: "step tool",
      inputSchema: z.object({}),
      execute: () => "step ok",
    };
    const childModel = new MockLanguageModelV4({
      doStream: [
        toolCallsStream([{ id: "c1", name: "step_tool", input: {} }], 25, 10),
        stopStream("finished summary", 35, 15),
      ],
    });
    const worker = defineSubagent({
      name: "observer",
      description: "emits progress",
      model: childModel,
      tools: { step_tool: childTool },
    });

    const parentModel = new MockLanguageModelV4({
      doStream: [
        toolCallsStream([{ id: "p_spawn", name: "spawn-agent", input: { agent: "observer", prompt: "go" } }]),
        stopStream("done"),
      ],
    });
    const session = createSession(defineAgent({ model: parentModel, subagents: [worker] }));
    const { chunks } = await drainTurn(session.stream("watch child"));

    const progressChunks = chunksOfType(chunks, "data-subagent-progress");
    expect(progressChunks.length).toBeGreaterThanOrEqual(3);
    expect(progressChunks.every((chunk) => chunk.transient === true)).toBe(true);
    expect(progressChunks.map((chunk) => chunk.data.phase)).toContain("started");
    expect(progressChunks.map((chunk) => chunk.data.phase)).toContain("running");
    expect(progressChunks.map((chunk) => chunk.data.phase)).toContain("completed");

    const refChunks = chunksOfType(chunks, "data-subagent-ref");
    expect(refChunks.length).toBe(2);
    const childId = refChunks[0]?.data.childConversationId;
    expect(typeof childId).toBe("string");
    expect(refChunks[0]?.id).toBe(childId);
    expect(refChunks[0]?.data.status).toBe("running");
    expect(refChunks[1]?.id).toBe(childId);
    expect(refChunks[1]?.data.status).toBe("completed");
    expect(typeof refChunks[1]?.data.durationMs).toBe("number");
    expect(refChunks[1]?.data.usage).toEqual({ inputTokens: 60, outputTokens: 25, totalTokens: 85 });

    const persistedMessages = session.toJSON().messages;
    expect(
      persistedMessages.some((msg) => msg.parts.some((part) => part.type === "data-subagent-progress")),
    ).toBe(false);
    const persistedRefs = persistedMessages.flatMap(subagentRefParts);
    expect(persistedRefs).toHaveLength(1);
    expect(persistedRefs[0]?.id).toBe(childId);
    expect(persistedRefs[0]?.data.status).toBe("completed");
    expect(persistedRefs[0]?.data.usage).toEqual({ inputTokens: 60, outputTokens: 25, totalTokens: 85 });
  });

  it("aggregates child tokens into metadata.subagentUsage without polluting lastStepInputTokens or metadata.usage", async () => {
    const childAModel = new MockLanguageModelV4({
      doStream: [
        toolCallsStream([{ id: "ca1", name: "noop", input: {} }], 500, 50),
        stopStream("a done", 600, 60),
      ],
    });
    const childBModel = new MockLanguageModelV4({
      doStream: [stopStream("b done", 700, 70)],
    });
    const noopTool: Tool = {
      description: "noop",
      inputSchema: z.object({}),
      execute: () => "ok",
    };
    const subA = defineSubagent({ name: "sub-a", description: "a", model: childAModel, tools: { noop: noopTool } });
    const subB = defineSubagent({ name: "sub-b", description: "b", model: childBModel });

    const parentModel = new MockLanguageModelV4({
      doStream: [
        toolCallsStream(
          [
            { id: "pa", name: "spawn-agent", input: { agent: "sub-a", prompt: "run a" } },
            { id: "pb", name: "spawn-agent", input: { agent: "sub-b", prompt: "run b" } },
          ],
          100,
          20,
        ),
        stopStream("summary", 130, 30),
      ],
    });
    const session = createSession(defineAgent({ model: parentModel, subagents: [subA, subB] }));
    await drainTurn(session.stream("run both"));

    const metadata = lastAssistantMessage(session.toJSON().messages)?.metadata;
    expect(metadata?.usage).toEqual({ inputTokens: 230, outputTokens: 50, totalTokens: 280 });
    expect(metadata?.lastStepInputTokens).toBe(130);
    expect(metadata?.subagentUsage).toEqual({ inputTokens: 1800, outputTokens: 180, totalTokens: 1980 });
  });

  it("forkContext passes active parent prefix via deriveActiveMessages and excludes trailing unsettled tool-call message", async () => {
    const childModel = new MockLanguageModelV4({
      doStream: [stopStream("forked ok")],
    });
    const forkedWorker = defineSubagent({
      name: "forked",
      description: "inherits active prefix",
      model: childModel,
      forkContext: true,
    });

    const resumedMessages: RunkoUIMessage[] = [
      { id: "u0", role: "user", parts: [{ type: "text", text: "OLD_COMPACTED_MESSAGE" }] },
      { id: "a0", role: "assistant", parts: [{ type: "text", text: "OLD_COMPACTED_REPLY" }] },
      {
        id: "cmp_1",
        role: "assistant",
        parts: [{ type: "text", text: "COMPACTED_SUMMARY_MARKER" }],
        metadata: {
          compaction: {
            upToMessageId: "a0",
            trigger: "manual",
            summarizedMessageCount: 2,
            tokensBefore: 100,
            tokensAfter: 20,
            durationMs: 10,
          },
        },
      },
      { id: "u1", role: "user", parts: [{ type: "text", text: "RECENT_PARENT_QUESTION" }] },
      { id: "a1", role: "assistant", parts: [{ type: "text", text: "RECENT_PARENT_ANSWER" }] },
    ];

    const parentModel = new MockLanguageModelV4({
      doStream: [
        toolCallsStream([{ id: "call_fork", name: "spawn-agent", input: { agent: "forked", prompt: "Continue task" } }]),
        stopStream("parent done"),
      ],
    });
    const session = createSession(defineAgent({ model: parentModel, subagents: [forkedWorker] }), {
      resume: {
        id: "parent-fork-session",
        turn: 1,
        messages: resumedMessages,
        createdAt: 1_700_000_000_000,
      },
    });
    const parentLedgerLenBefore = session.toJSON().messages.length;
    await drainTurn(session.stream("CURRENT_TURN_USER_MSG"));

    const childPrompt = promptText(childModel.doStreamCalls[0]);
    expect(childPrompt).not.toContain("OLD_COMPACTED_MESSAGE");
    expect(childPrompt).not.toContain("OLD_COMPACTED_REPLY");
    expect(childPrompt).toContain("COMPACTED_SUMMARY_MARKER");
    expect(childPrompt).toContain("RECENT_PARENT_QUESTION");
    expect(childPrompt).toContain("RECENT_PARENT_ANSWER");
    expect(childPrompt).toContain("CURRENT_TURN_USER_MSG");
    expect(childPrompt).not.toContain("call_fork");
    expect(childPrompt).not.toContain("spawn-agent");
    expect(childPrompt).toContain("Continue task");

    const parentMessagesAfter = session.toJSON().messages;
    expect(parentMessagesAfter.length).toBe(parentLedgerLenBefore + 3);
    expect(parentMessagesAfter.slice(0, parentLedgerLenBefore)).toEqual(resumedMessages);
  });
});

describe("subagent depth and concurrency limits", () => {
  it("disables spawn-agent inside children under default maxDepth: 1 even when canSpawnAgents is true", async () => {
    const childModel = new MockLanguageModelV4({
      doStream: [stopStream("child done")],
    });
    const child = defineSubagent({
      name: "child",
      description: "tries to spawn",
      model: childModel,
      canSpawnAgents: true,
    });
    const parentModel = new MockLanguageModelV4({
      doStream: [
        toolCallsStream([{ id: "p1", name: "spawn-agent", input: { agent: "child", prompt: "go" } }]),
        stopStream("done"),
      ],
    });

    const session = createSession(defineAgent({ model: parentModel, subagents: [child] }));
    await drainTurn(session.stream("start"));

    expect(toolNamesOf(childModel.doStreamCalls[0])).not.toContain("spawn-agent");
    expect(systemContentOf(childModel.doStreamCalls[0]) ?? "").not.toContain("<available_subagents>");
  });

  it("allows nested spawning when maxDepth: 2 and canSpawnAgents: true, while blocking grandchildren and non-enabled roles", async () => {
    const grandchildModel = new MockLanguageModelV4({
      doStream: async () => stopStream("grandchild result"),
    });
    const grandchild = defineSubagent({
      name: "leaf",
      description: "leaf worker",
      model: grandchildModel,
    });
    const coordinatorModel = new MockLanguageModelV4({
      doStream: [
        toolCallsStream([{ id: "c_spawn", name: "spawn-agent", input: { agent: "leaf", prompt: "run leaf" } }]),
        stopStream("coordinator done"),
      ],
    });
    const coordinator = defineSubagent({
      name: "coordinator",
      description: "can spawn leaf",
      model: coordinatorModel,
      canSpawnAgents: true,
    });
    const parentModel = new MockLanguageModelV4({
      doStream: [
        toolCallsStream([
          { id: "p_coord", name: "spawn-agent", input: { agent: "coordinator", prompt: "delegate" } },
          { id: "p_leaf", name: "spawn-agent", input: { agent: "leaf", prompt: "direct leaf" } },
        ]),
        stopStream("all nested done"),
      ],
    });

    const session = createSession(
      defineAgent({
        model: parentModel,
        subagents: [coordinator, grandchild],
        subagentLimits: { maxDepth: 2 },
      }),
    );
    await drainTurn(session.stream("go deep"));

    expect(toolNamesOf(coordinatorModel.doStreamCalls[0])).toContain("spawn-agent");
    expect(systemContentOf(coordinatorModel.doStreamCalls[0])).toContain("<available_subagents>");

    expect(toolNamesOf(grandchildModel.doStreamCalls[0])).not.toContain("spawn-agent");
    expect(systemContentOf(grandchildModel.doStreamCalls[0]) ?? "").not.toContain("<available_subagents>");

    expect(toolNamesOf(grandchildModel.doStreamCalls[1])).not.toContain("spawn-agent");
    expect(systemContentOf(grandchildModel.doStreamCalls[1]) ?? "").not.toContain("<available_subagents>");

    const parentOutputs = allToolParts(session.toJSON().messages);
    expect(parentOutputs.map((part) => part.state)).toEqual(["output-available", "output-available"]);
    expect(parentOutputs[0]?.output).toMatchObject({ status: "completed", summary: "coordinator done" });
    expect(parentOutputs[1]?.output).toMatchObject({ status: "completed", summary: "grandchild result" });
  });

  it("rejects spawning when active subagents reach maxConcurrent", async () => {
    const firstEntered = createDeferred();
    const releaseFirst = createDeferred();
    const slowModel = new MockLanguageModelV4({
      doStream: async () => {
        firstEntered.resolve();
        await withTimeout(releaseFirst.promise, 500, "releaseFirst");
        return stopStream("first finished");
      },
    });
    const worker = defineSubagent({
      name: "limited-worker",
      description: "concurrency capped",
      model: slowModel,
    });
    const parentModel = new MockLanguageModelV4({
      doStream: [
        toolCallsStream([
          { id: "call_1", name: "spawn-agent", input: { agent: "limited-worker", prompt: "first" } },
          { id: "call_2", name: "spawn-agent", input: { agent: "limited-worker", prompt: "second" } },
        ]),
        stopStream("done"),
      ],
    });
    const session = createSession(
      defineAgent({
        model: parentModel,
        subagents: [worker],
        subagentLimits: { maxConcurrent: 1 },
      }),
    );

    const chunks: RunkoChunk[] = [];
    const gen = session.stream("spawn two");
    let step = await gen.next();
    while (!step.done) {
      const chunk = step.value;
      chunks.push(chunk);
      if (chunk.type === "tool-output-available" && isRecord(chunk.output) && chunk.output.isError === true) {
        await withTimeout(firstEntered.promise, 500, "first subagent to start");
        releaseFirst.resolve();
      }
      step = await gen.next();
    }

    const outputs = allToolParts(session.toJSON().messages);
    const byCallId = new Map(outputs.map((part) => [part.toolCallId, part.output]));
    expect(byCallId.get("call_1")).toMatchObject({ status: "completed", summary: "first finished" });
    expect(byCallId.get("call_2")).toMatchObject({
      isError: true,
      content: expect.stringContaining("concurrent subagent limit reached (1/1)"),
    });

    const tool = createSyncSpawnAgentTool({
      parentAgent: defineAgent({ model: new MockLanguageModelV4({}) }),
      subagents: [worker],
      maxConcurrent: 1,
      activeCounter: { count: 1, max: 1 },
    });
    const directResult = await tool.execute(
      { agent: "limited-worker", prompt: "blocked" },
      {
        fs: {
          readFile: () => Promise.reject(new Error("unused")),
          writeFile: () => Promise.reject(new Error("unused")),
          rm: () => Promise.reject(new Error("unused")),
          mkdir: () => Promise.reject(new Error("unused")),
          readdir: () => Promise.reject(new Error("unused")),
          stat: () => Promise.reject(new Error("unused")),
          glob: () => Promise.reject(new Error("unused")),
        },
        abortSignal: new AbortController().signal,
        callId: "direct_call",
        session: { id: "s1", turn: 1 },
        getSkill: () => ({ file: () => ({ text: () => Promise.reject(new Error("unused")) }) }),
        update: () => undefined,
        suspend: () => {
          throw new Error("unused");
        },
      },
    );
    expect(directResult).toMatchObject({
      isError: true,
      content: expect.stringContaining("concurrent subagent limit reached (1/1)"),
    });
  });
});
