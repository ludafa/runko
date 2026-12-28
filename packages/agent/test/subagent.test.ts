/**
 * `@runko/agent` 完整档子代理主链路与边界集成测试。
 *
 * 覆盖：
 * 1. 固定 `tools` 列表与 `<available_subagents>` 前缀缓存稳定性 + 无 `persistence.subagents` 轻档回落；
 * 2. `list-agents` 防轮询护栏（连续 running 触发、插入其他工具清零、非纯 running 不误发）；
 * 3. `stop-agent` 自保护与单停 / `"all"` 停机；
 * 4. 同节点亲和执行与 `ctx.subagent.parentFs` 透传（含父轮先结束保活）；
 * 5. `awaiting-subagent` 挂起（`memoryWindow: 0` 与短窗口超窗）、跨实例恢复、`alsoSettle` 一次性结清与语义解耦；
 * 6. 嵌套深度（`maxDepth = 1/2`、`canSpawnAgents`）与整树并发闸门（含同一步并发竞态）；
 * 7. 级联 `abort`（活跃父与已挂起父）、`recover()` 孤儿子收口并自动唤醒父会话、`forkContext: true` 与悬空尾部裁剪。
 */
import type { RunkoFS, RunkoUIMessage, SubagentDefinition } from "@runko/core";
import { pendingCallIds } from "@runko/core";
import { fromMemory } from "@runko/virtual-fs";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type {
  AcquireContext,
  AcquireResult,
  AgentRuntime,
  Arbitration,
  Frame,
  Grant,
  OwnershipInfo,
  Persistence,
  PrepareTurnContext,
  StaleOwnership,
  SubagentDispatcher,
  SubagentLink,
} from "../src/index.js";
import {
  ABORT_REASON_SHUTDOWN,
  createAgentRuntime,
  defaultSessionFactory,
  memoryPersistence,
} from "../src/index.js";
import { buildForkedPrefix, foldMessagesById } from "../src/runtime/subagent-bridge.js";
import { sharedArbitration } from "./helpers/shared-arbitration.js";

type DoStreamArgs = Parameters<MockLanguageModelV4["doStream"]>[0];
type DoStreamResult = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolveFn: (value: T) => void = () => undefined;
  let rejectFn: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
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

interface ToolCallSpec {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
}

function toolCallsResult(calls: ToolCallSpec[], inputTokens = 100, outputTokens = 10): DoStreamResult {
  const toolCallsReason: { unified: "tool-calls"; raw: undefined } = { unified: "tool-calls", raw: undefined };
  const toolCallChunks: {
    type: "tool-call";
    toolCallId: string;
    toolName: string;
    input: string;
  }[] = calls.map((call) => ({
    type: "tool-call",
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    input: JSON.stringify(call.input),
  }));
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start", warnings: [] },
        ...toolCallChunks,
        { type: "finish", finishReason: toolCallsReason, usage: usageOf(inputTokens, outputTokens) },
      ],
      initialDelayInMs: null,
      chunkDelayInMs: null,
    }),
  };
}

function systemTextOf(prompt: DoStreamArgs["prompt"]): string {
  const systemMsg = prompt.find((msg) => msg.role === "system");
  if (systemMsg === undefined) {
    return "";
  }
  return systemMsg.content;
}

function extractUserText(prompt: DoStreamArgs["prompt"]): string {
  for (let i = prompt.length - 1; i >= 0; i -= 1) {
    const msg = prompt[i];
    if (msg?.role !== "user") {
      continue;
    }
    return msg.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("");
  }
  return "";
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
        typeof rawOutput === "object" && rawOutput !== null && "value" in rawOutput
          ? rawOutput.value
          : rawOutput;
      outputs.push({ toolCallId: part.toolCallId, toolName: part.toolName, value });
    }
  }
  return outputs;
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

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) {
    return 0;
  }
  let count = 0;
  let idx = 0;
  for (;;) {
    const found = haystack.indexOf(needle, idx);
    if (found === -1) {
      return count;
    }
    count += 1;
    idx = found + needle.length;
  }
}

async function waitIdle(runtime: AgentRuntime, conversationId: string): Promise<void> {
  await vi.waitFor(async () => {
    expect((await runtime.getActivity(conversationId)).active).toBe(false);
  });
}

async function waitUntilSuspended(runtime: AgentRuntime, conversationId: string): Promise<RunkoUIMessage> {
  let last: RunkoUIMessage | undefined;
  await vi.waitFor(async () => {
    const rows = await runtime.readLedger(conversationId);
    const folded = foldMessagesById(rows);
    const candidate = folded.at(-1);
    expect(candidate?.metadata?.status).toBe("suspended");
    last = candidate;
  });
  if (last === undefined) {
    throw new Error(`Expected conversation "${conversationId}" to end with a suspended message.`);
  }
  return last;
}

function waitForAbort(signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) {
    return new Promise(() => undefined);
  }
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

function createAbortAwareTextResult(signal: AbortSignal | undefined, started?: Deferred<void>): DoStreamResult {
  const stopReason: { unified: "stop"; raw: undefined } = { unified: "stop", raw: undefined };
  return {
    stream: new ReadableStream({
      async start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        started?.resolve();
        await waitForAbort(signal);
        controller.enqueue({ type: "text-start", id: "t1" });
        controller.enqueue({ type: "text-delta", id: "t1", delta: "aborted-after-signal" });
        controller.enqueue({ type: "text-end", id: "t1" });
        controller.enqueue({ type: "finish", finishReason: stopReason, usage: usageOf(5, 5) });
        controller.close();
      },
    }),
  };
}

function createHeldTextResult(gate: Deferred<string>, started?: Deferred<void>, inputTokens = 40, outputTokens = 12): DoStreamResult {
  const stopReason: { unified: "stop"; raw: undefined } = { unified: "stop", raw: undefined };
  return {
    stream: new ReadableStream({
      async start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        started?.resolve();
        const text = await gate.promise;
        controller.enqueue({ type: "text-start", id: "t1" });
        controller.enqueue({ type: "text-delta", id: "t1", delta: text });
        controller.enqueue({ type: "text-end", id: "t1" });
        controller.enqueue({ type: "finish", finishReason: stopReason, usage: usageOf(inputTokens, outputTokens) });
        controller.close();
      },
    }),
  };
}

function createArbitrationWithStale(staleIds: string[]): Arbitration {
  const stale = new Set(staleIds);
  const active = new Map<string, number>();
  let seqMap = new Map<string, number>();
  let nextToken = 1;

  function grantFor(conversationId: string, token: number): Grant {
    const controller = new AbortController();
    let released = false;
    const isMine = (): boolean => !released && active.get(conversationId) === token;
    return {
      conversationId,
      holder: "restarted-node",
      signal: controller.signal,
      get valid() {
        return isMine();
      },
      nextSeq: () => {
        if (!isMine()) {
          return Promise.resolve({ ok: false, reason: "lost_ownership" });
        }
        const next = (seqMap.get(conversationId) ?? 0) + 1;
        seqMap.set(conversationId, next);
        return Promise.resolve({ ok: true, seq: next });
      },
      release: () => {
        if (isMine()) {
          active.delete(conversationId);
        }
        released = true;
        return Promise.resolve();
      },
    };
  }

  return {
    async acquire(conversationId: string, ctx: AcquireContext): Promise<AcquireResult> {
      if (stale.has(conversationId) || active.has(conversationId)) {
        return { ok: false, reason: "busy", holder: "crashed-node" };
      }
      const seeded = await ctx.seedSeq();
      const current = seqMap.get(conversationId) ?? 0;
      if (seeded > current) {
        seqMap.set(conversationId, seeded);
      }
      if (stale.has(conversationId) || active.has(conversationId)) {
        return { ok: false, reason: "busy", holder: "crashed-node" };
      }
      const token = nextToken;
      nextToken += 1;
      active.set(conversationId, token);
      return { ok: true, grant: grantFor(conversationId, token) };
    },
    inspect(conversationId: string): Promise<OwnershipInfo> {
      if (active.has(conversationId)) {
        return Promise.resolve({ held: true, holder: "restarted-node" });
      }
      if (stale.has(conversationId)) {
        return Promise.resolve({ held: true, holder: "crashed-node" });
      }
      return Promise.resolve({ held: false });
    },
    listStale(): Promise<StaleOwnership[]> {
      return Promise.resolve([...stale].map((conversationId) => ({ conversationId, holder: "crashed-node" })));
    },
    clearStale(conversationId: string): Promise<void> {
      stale.delete(conversationId);
      return Promise.resolve();
    },
  };
}

describe("@runko/agent 完整档子代理", () => {
  describe("固定 tools 列表与缓存前缀", () => {
    it("配齐 subagents 与 persistence.subagents 时五件套跨多轮逐字节一致且 <available_subagents> 升序去重", async () => {
      const parentSnapshots: { toolNames: string[]; toolsJson: string; system: string }[] = [];
      let parentStep = 0;
      const childGate = createDeferred<string>();
      const childStarted = createDeferred<void>();
      let asyncChildId = "";

      const subagents: SubagentDefinition[] = [
        { name: "zeta", description: "Zeta helper" },
        { name: "alpha", description: "Alpha helper" },
        { name: "middle", description: "Middle helper" },
      ];

      const parentModel = new MockLanguageModelV4({
        doStream: async (options) => {
          parentSnapshots.push({
            toolNames: getToolNames(options),
            toolsJson: JSON.stringify(options.tools ?? []),
            system: systemTextOf(options.prompt),
          });
          parentStep += 1;
          if (parentStep === 1) {
            return toolCallsResult([{ toolCallId: "list-idle", toolName: "list-agents", input: {} }]);
          }
          if (parentStep === 2) {
            return textResult("idle round completed");
          }
          if (parentStep === 3) {
            return toolCallsResult([
              {
                toolCallId: "spawn-async",
                toolName: "spawn-agent",
                input: { agent: "middle", prompt: "bg task", mode: "async" },
              },
            ]);
          }
          if (parentStep === 4) {
            const outputs = extractToolOutputs(options.prompt);
            const spawned = outputs.find((item) => item.toolCallId === "spawn-async");
            asyncChildId = getStringField(spawned?.value, "agentId") ?? "";
            return toolCallsResult([
              {
                toolCallId: "spawn-sync",
                toolName: "spawn-agent",
                input: { agent: "alpha", prompt: "sync task", mode: "sync" },
              },
            ]);
          }
          return textResult(`all settled: ${asyncChildId}`);
        },
      });

      const childModel = new MockLanguageModelV4({
        doStream: async () => createHeldTextResult(childGate, childStarted),
      });

      const persistence = memoryPersistence();
      const runtime = createAgentRuntime({
        agent: {
          model: parentModel,
          instructions: "You are the coordinator.",
          builtinTools: false,
          subagents,
        },
        persistence,
        human: { askUser: false },
        suspend: { memoryWindow: 0 },
        prepareTurn: (ctx) => ({
          ...(ctx.subagent !== undefined ? { model: childModel } : {}),
        }),
      });

      try {
        // 第 1 轮（空闲态）：只调 list-agents，不派发。
        expect((await runtime.enqueue("parent-prefix", { text: "round 1" })).mode).toBe("started");
        await waitIdle(runtime, "parent-prefix");

        // 第 2 轮（派发 → 挂起）：async + sync spawn-agent，`memoryWindow: 0` 触发挂起。
        expect((await runtime.enqueue("parent-prefix", { text: "round 2" })).mode).toBe("started");
        const suspended = await waitUntilSuspended(runtime, "parent-prefix");
        expect(suspended.metadata?.suspended?.reason).toBe("awaiting-subagent");

        await childStarted.promise;
        childGate.resolve("child finished cleanly");

        // 恢复 → 完成：子会话结束后父会话自动唤醒并输出最终答复。
        await vi.waitFor(async () => {
          const rows = await runtime.readLedger("parent-prefix");
          const last = foldMessagesById(rows).at(-1);
          expect(last?.metadata?.status).toBe("completed");
          expect(last?.parts.some((p) => p.type === "text" && p.text.startsWith("all settled: "))).toBe(true);
        });

        expect(parentSnapshots.length).toBe(5);
        const first = parentSnapshots[0];
        if (first === undefined) {
          throw new Error("Expected at least one captured parent snapshot.");
        }

        const expectedTools = ["spawn-agent", "message-agent", "wait-agent", "stop-agent", "list-agents"];
        expect(first.toolNames).toEqual(expectedTools);
        expect(countOccurrences(first.system, "<available_subagents>")).toBe(1);
        expect(first.system).toContain(
          "<available_subagents>\nalpha: Alpha helper\nmiddle: Middle helper\nzeta: Zeta helper\n</available_subagents>",
        );

        for (const snap of parentSnapshots) {
          expect(snap.toolNames).toEqual(expectedTools);
          expect(snap.toolsJson).toBe(first.toolsJson);
          expect(snap.system).toBe(first.system);
        }
      } finally {
        childGate.resolve("cleanup");
      }
    });

    it("未配置 persistence.subagents 时回落 core 轻档同步版 spawn-agent 且不暴露其余 4 个工具", async () => {
      const base = memoryPersistence();
      const lightPersistence: Persistence = {
        ledger: base.ledger,
        decisions: base.decisions,
        queue: base.queue,
      };
      const capturedTools: string[][] = [];
      const capturedSystems: string[] = [];
      let parentStep = 0;

      const model = new MockLanguageModelV4({
        doStream: async (options) => {
          const promptText = extractUserText(options.prompt);
          if (promptText === "light task") {
            return textResult("light worker reply");
          }
          capturedTools.push(getToolNames(options));
          capturedSystems.push(systemTextOf(options.prompt));
          parentStep += 1;
          if (parentStep === 1) {
            return toolCallsResult([
              {
                toolCallId: "light-spawn-1",
                toolName: "spawn-agent",
                input: { agent: "worker", prompt: "light task" },
              },
            ]);
          }
          const outputs = extractToolOutputs(options.prompt);
          const summary = getStringField(outputs[0]?.value, "summary") ?? "";
          return textResult(`parent got: ${summary}`);
        },
      });

      const runtime = createAgentRuntime({
        agent: {
          model,
          builtinTools: false,
          subagents: [{ name: "worker", description: "light worker" }],
        },
        persistence: lightPersistence,
        human: { askUser: false },
        prepareTurn: () => ({}),
      });

      expect((await runtime.enqueue("light-parent", { text: "go" })).mode).toBe("started");
      await waitIdle(runtime, "light-parent");

      expect(capturedTools[0]).toEqual(["spawn-agent"]);
      expect(capturedTools[0]).not.toContain("message-agent");
      expect(capturedTools[0]).not.toContain("wait-agent");
      expect(capturedTools[0]).not.toContain("stop-agent");
      expect(capturedTools[0]).not.toContain("list-agents");
      expect(countOccurrences(capturedSystems[0] ?? "", "<available_subagents>")).toBe(1);
      expect(await runtime.listSubagents("light-parent")).toEqual([]);

      const ledger = await runtime.readLedger("light-parent");
      const last = foldMessagesById(ledger).at(-1);
      expect(last?.parts.some((p) => p.type === "text" && p.text.includes("light worker reply"))).toBe(true);
    });
  });

  describe("list-agents 防轮询护栏", () => {
    it("连续 2 次全 running 时返回 hint，插入其他工具调用后计数清零", async () => {
      const childGate = createDeferred<string>();
      const childStarted = createDeferred<void>();
      const listOutputs: unknown[] = [];
      let parentStep = 0;

      const parentModel = new MockLanguageModelV4({
        doStream: async (options) => {
          for (const out of extractToolOutputs(options.prompt)) {
            if (out.toolName === "list-agents" && !listOutputs.some((seen) => seen === out.value)) {
              listOutputs.push(out.value);
            }
          }
          parentStep += 1;
          if (parentStep === 1) {
            return toolCallsResult([
              {
                toolCallId: "spawn-1",
                toolName: "spawn-agent",
                input: { agent: "worker", prompt: "stay running", mode: "async" },
              },
            ]);
          }
          if (parentStep === 2) {
            await childStarted.promise;
            return toolCallsResult([{ toolCallId: "list-1", toolName: "list-agents", input: {} }]);
          }
          if (parentStep === 3) {
            return toolCallsResult([{ toolCallId: "list-2", toolName: "list-agents", input: {} }]);
          }
          if (parentStep === 4) {
            return toolCallsResult([{ toolCallId: "ping-1", toolName: "ping", input: {} }]);
          }
          if (parentStep === 5) {
            return toolCallsResult([{ toolCallId: "list-3", toolName: "list-agents", input: {} }]);
          }
          if (parentStep === 6) {
            return toolCallsResult([{ toolCallId: "list-4", toolName: "list-agents", input: {} }]);
          }
          return textResult("done polling check");
        },
      });

      const childModel = new MockLanguageModelV4({
        doStream: async () => createHeldTextResult(childGate, childStarted),
      });

      const runtime = createAgentRuntime({
        agent: {
          model: parentModel,
          builtinTools: false,
          subagents: [{ name: "worker", description: "slow worker" }],
          tools: {
            ping: {
              description: "no-op tool to break consecutive list-agents streak",
              inputSchema: z.object({}),
              readOnly: true,
              execute: () => ({ ok: true }),
            },
          },
        },
        persistence: memoryPersistence(),
        human: { askUser: false },
        prepareTurn: (ctx) => ({
          ...(ctx.subagent !== undefined ? { model: childModel } : {}),
        }),
      });

      try {
        await runtime.enqueue("poll-parent", { text: "start" });
        await waitIdle(runtime, "poll-parent");

        expect(listOutputs).toHaveLength(4);
        // 第 1 次无 hint，第 2 次触发 hint。
        expect(getStringField(listOutputs[0], "hint")).toBeUndefined();
        expect(getStringField(listOutputs[1], "hint")).toContain("wait-agent");
        // 中间插入 ping 后清零：第 3 次无 hint，第 4 次再次触发 hint。
        expect(getStringField(listOutputs[2], "hint")).toBeUndefined();
        expect(getStringField(listOutputs[3], "hint")).toContain("wait-agent");
      } finally {
        childGate.resolve("done");
        await waitIdle(runtime, "poll-parent");
      }
    });

    it("有子会话处于 awaiting-human 时连续调用 list-agents 不误发轮询提示", async () => {
      const listOutputs: unknown[] = [];
      let parentStep = 0;

      const persistence = memoryPersistence();
      const parentModel = new MockLanguageModelV4({
        doStream: async (options) => {
          for (const out of extractToolOutputs(options.prompt)) {
            if (out.toolName === "list-agents" && !listOutputs.some((seen) => seen === out.value)) {
              listOutputs.push(out.value);
            }
          }
          parentStep += 1;
          if (parentStep === 1) {
            return toolCallsResult([
              {
                toolCallId: "spawn-human",
                toolName: "spawn-agent",
                input: { agent: "worker", prompt: "need approval", mode: "async" },
              },
            ]);
          }
          if (parentStep === 2) {
            await vi.waitFor(async () => {
              const links = await persistence.subagents?.listByParent("human-poll-parent") ?? [];
              expect(links[0]?.status).toBe("awaiting-human");
            });
            return toolCallsResult([{ toolCallId: "list-h1", toolName: "list-agents", input: {} }]);
          }
          if (parentStep === 3) {
            return toolCallsResult([{ toolCallId: "list-h2", toolName: "list-agents", input: {} }]);
          }
          return textResult("done");
        },
      });

      const childModel = new MockLanguageModelV4({
        doStream: async () =>
          toolCallsResult([{ toolCallId: "danger-1", toolName: "danger", input: {} }]),
      });

      const runtime = createAgentRuntime({
        agent: {
          model: parentModel,
          builtinTools: false,
          subagents: [{ name: "worker", description: "asks approval" }],
          tools: {
            danger: {
              description: "requires approval",
              inputSchema: z.object({}),
              approval: "review",
              execute: () => ({ ok: true }),
            },
          },
        },
        persistence,
        human: { askUser: false },
        suspend: { memoryWindow: 0 },
        prepareTurn: (ctx) => ({
          ...(ctx.subagent !== undefined
            ? {
                model: childModel,
                onApproval: (_input, info) => (info.toolName === "danger" ? "review" : "allow"),
              }
            : {}),
        }),
      });

      await runtime.enqueue("human-poll-parent", { text: "start" });
      await waitIdle(runtime, "human-poll-parent");

      expect(listOutputs).toHaveLength(2);
      expect(getStringField(listOutputs[0], "hint")).toBeUndefined();
      expect(getStringField(listOutputs[1], "hint")).toBeUndefined();
    });
  });

  describe("stop-agent 自保护与 \"all\"", () => {
    it("拒绝停止自身 conversationId，单停仅停目标子会话，\"all\" 停全部活跃子会话", async () => {
      const parentId = "stop-parent";
      let parentStep = 0;
      let childAId = "";
      let childBId = "";
      let childCId = "";
      const startedCount = { value: 0 };
      const allTwoStarted = createDeferred<void>();
      const thirdStarted = createDeferred<void>();
      const toolResults = new Map<string, unknown>();

      const parentModel = new MockLanguageModelV4({
        doStream: async (options) => {
          for (const out of extractToolOutputs(options.prompt)) {
            toolResults.set(out.toolCallId, out.value);
          }
          parentStep += 1;
          if (parentStep === 1) {
            return toolCallsResult([
              { toolCallId: "sa", toolName: "spawn-agent", input: { agent: "worker", prompt: "A", mode: "async" } },
              { toolCallId: "sb", toolName: "spawn-agent", input: { agent: "worker", prompt: "B", mode: "async" } },
            ]);
          }
          if (parentStep === 2) {
            childAId = getStringField(toolResults.get("sa"), "agentId") ?? "";
            childBId = getStringField(toolResults.get("sb"), "agentId") ?? "";
            await allTwoStarted.promise;
            return toolCallsResult([
              { toolCallId: "stop-self", toolName: "stop-agent", input: { agentId: parentId } },
            ]);
          }
          if (parentStep === 3) {
            return toolCallsResult([
              { toolCallId: "stop-a", toolName: "stop-agent", input: { agentId: childAId, reason: "stop A only" } },
            ]);
          }
          if (parentStep === 4) {
            return toolCallsResult([
              { toolCallId: "stop-a-again", toolName: "stop-agent", input: { agentId: childAId } },
              { toolCallId: "sc", toolName: "spawn-agent", input: { agent: "worker", prompt: "C", mode: "async" } },
            ]);
          }
          if (parentStep === 5) {
            childCId = getStringField(toolResults.get("sc"), "agentId") ?? "";
            await thirdStarted.promise;
            return toolCallsResult([
              { toolCallId: "stop-all", toolName: "stop-agent", input: { agentId: "all", reason: "stop rest" } },
            ]);
          }
          return textResult("stop sequence completed");
        },
      });

      const childModel = new MockLanguageModelV4({
        doStream: async (options) => {
          startedCount.value += 1;
          if (startedCount.value === 2) {
            allTwoStarted.resolve();
          }
          if (startedCount.value === 3) {
            thirdStarted.resolve();
          }
          return createAbortAwareTextResult(options.abortSignal);
        },
      });

      const runtime = createAgentRuntime({
        agent: {
          model: parentModel,
          builtinTools: false,
          subagents: [{ name: "worker", description: "long worker" }],
        },
        persistence: memoryPersistence(),
        human: { askUser: false },
        prepareTurn: (ctx) => ({
          ...(ctx.subagent !== undefined ? { model: childModel } : {}),
        }),
      });

      await runtime.enqueue(parentId, { text: "run stop tests" });
      await waitIdle(runtime, parentId);

      // 自保护：拒绝且父轮正常完成。
      const selfRes = toolResults.get("stop-self");
      expect(isRecord(selfRes) && selfRes.isError === true).toBe(true);
      expect(getStringField(selfRes, "content")).toContain("Cannot stop yourself");

      // 单停 A 返回 aborted，再停 A 返回 alreadySettled。
      const stopARes = toolResults.get("stop-a");
      expect(getStringField(stopARes, "agentId")).toBe(childAId);
      expect(getStringField(stopARes, "status")).toBe("aborted");

      const stopAAgain = toolResults.get("stop-a-again");
      expect(isRecord(stopAAgain) && stopAAgain.alreadySettled === true).toBe(true);

      // "all" 仅停 B 与 C。
      const stopAllRes = toolResults.get("stop-all");
      expect(isRecord(stopAllRes) && stopAllRes.count === 2).toBe(true);
      if (isRecord(stopAllRes) && Array.isArray(stopAllRes.stopped)) {
        const stoppedIds = stopAllRes.stopped
          .map((item) => getStringField(item, "agentId"))
          .sort();
        expect(stoppedIds).toEqual([childBId, childCId].sort());
      } else {
        throw new Error("Expected stopped array in stop-agent(\"all\") result.");
      }

      const links = await runtime.listSubagents(parentId);
      expect(links).toHaveLength(3);
      for (const link of links) {
        expect(link.status).toBe("aborted");
      }
      const last = foldMessagesById(await runtime.readLedger(parentId)).at(-1);
      expect(last?.parts.some((p) => p.type === "text" && p.text === "stop sequence completed")).toBe(true);
    });
  });

  describe("同节点亲和执行与 parentFs 透传", () => {
    it("默认 localDispatcher 本进程执行并透传 ctx.subagent 与 parentFs 引用（含父轮先结束保活）", async () => {
      const parentFs: RunkoFS = fromMemory({ "/hello.txt": "world" });
      const seenSubagentContexts: NonNullable<PrepareTurnContext["subagent"]>[] = [];
      const childPrepareGate = createDeferred<void>();
      const childStarted = createDeferred<void>();
      let parentStep = 0;

      const parentModel = new MockLanguageModelV4({
        doStream: async () => {
          parentStep += 1;
          if (parentStep === 1) {
            return toolCallsResult([
              {
                toolCallId: "spawn-fs",
                toolName: "spawn-agent",
                input: { agent: "reviewer", prompt: "inspect fs", mode: "async" },
              },
            ]);
          }
          return textResult("parent finished early");
        },
      });

      const childModel = new MockLanguageModelV4({
        doStream: async () => {
          childStarted.resolve();
          return textResult("fs inspected");
        },
      });

      const runtime = createAgentRuntime({
        agent: {
          model: parentModel,
          builtinTools: false,
          subagents: [
            {
              name: "reviewer",
              description: "reviews workspace",
              workspaceMode: "overlay",
              hitl: "auto-deny",
            },
          ],
        },
        persistence: memoryPersistence(),
        human: { askUser: false },
        prepareTurn: async (ctx) => {
          if (ctx.subagent !== undefined) {
            // 等待父轮先收尾，验证 retainParentFsForChild 仍保住了 parentFs 引用。
            await childPrepareGate.promise;
            seenSubagentContexts.push(ctx.subagent);
            return { model: childModel, fs: ctx.subagent.parentFs };
          }
          return { fs: parentFs };
        },
      });

      await runtime.enqueue("fs-parent", { text: "spawn async reviewer" });
      await waitIdle(runtime, "fs-parent");

      // 父轮已结束，此刻放行子会话装配。
      childPrepareGate.resolve();
      await childStarted.promise;

      await vi.waitFor(async () => {
        const links = await runtime.listSubagents("fs-parent");
        expect(links[0]?.status).toBe("completed");
      });

      expect(seenSubagentContexts).toHaveLength(1);
      const sub = seenSubagentContexts[0];
      expect(sub?.parentConversationId).toBe("fs-parent");
      expect(sub?.rootConversationId).toBe("fs-parent");
      expect(sub?.agentName).toBe("reviewer");
      expect(sub?.depth).toBe(1);
      expect(sub?.workspaceMode).toBe("overlay");
      expect(sub?.hitl).toBe("auto-deny");
      expect(sub?.parentFs).toBe(parentFs);
    });
  });

  describe("awaiting-subagent 挂起与跨实例恢复", () => {
    it("memoryWindow: 0 下同步 spawn-agent 与 wait-agent 均以 suspended.reason = awaiting-subagent 收尾", async () => {
      const gate1 = createDeferred<string>();
      const gate2 = createDeferred<string>();
      let parentStep = 0;

      const parentModel = new MockLanguageModelV4({
        doStream: async (options) => {
          parentStep += 1;
          if (parentStep === 1) {
            return toolCallsResult([
              { toolCallId: "sync-1", toolName: "spawn-agent", input: { agent: "worker", prompt: "task 1", mode: "sync" } },
            ]);
          }
          if (parentStep === 2) {
            return toolCallsResult([
              { toolCallId: "async-2", toolName: "spawn-agent", input: { agent: "worker", prompt: "task 2", mode: "async" } },
            ]);
          }
          if (parentStep === 3) {
            const spawned = extractToolOutputs(options.prompt).find((out) => out.toolCallId === "async-2");
            const id2 = getStringField(spawned?.value, "agentId") ?? "";
            return toolCallsResult([
              { toolCallId: "wait-2", toolName: "wait-agent", input: { agentIds: [id2] } },
            ]);
          }
          return textResult("both phases resumed");
        },
      });

      const childModel = new MockLanguageModelV4({
        doStream: async (options) => {
          const text = extractUserText(options.prompt);
          if (text === "task 1") {
            return createHeldTextResult(gate1);
          }
          return createHeldTextResult(gate2);
        },
      });

      const runtime = createAgentRuntime({
        agent: {
          model: parentModel,
          builtinTools: false,
          subagents: [{ name: "worker", description: "worker" }],
        },
        persistence: memoryPersistence(),
        human: { askUser: false },
        suspend: { memoryWindow: 0 },
        prepareTurn: (ctx) => ({
          ...(ctx.subagent !== undefined ? { model: childModel } : {}),
        }),
      });

      try {
        // 第 1 阶段：同步 spawn-agent 挂起。
        await runtime.enqueue("suspend-modes-parent", { text: "go" });
        const suspended1 = await waitUntilSuspended(runtime, "suspend-modes-parent");
        expect(suspended1.metadata?.suspended?.reason).toBe("awaiting-subagent");
        gate1.resolve("res-1");

        // 恢复后进入第 2 阶段：async spawn + wait-agent 挂起。
        await vi.waitFor(async () => {
          const rows = await runtime.readLedger("suspend-modes-parent");
          const last = foldMessagesById(rows).at(-1);
          expect(last?.metadata?.status).toBe("suspended");
          expect(last?.metadata?.suspended?.callIds).toContain("wait-2");
          expect(last?.metadata?.suspended?.reason).toBe("awaiting-subagent");
        });

        gate2.resolve("res-2");

        await vi.waitFor(async () => {
          const last = foldMessagesById(await runtime.readLedger("suspend-modes-parent")).at(-1);
          expect(last?.metadata?.status).toBe("completed");
          expect(last?.parts.some((p) => p.type === "text" && p.text === "both phases resumed")).toBe(true);
        });
      } finally {
        gate1.resolve("cleanup");
        gate2.resolve("cleanup");
      }
    });

    it("短窗口（30ms）超窗后以 awaiting-subagent 挂起", async () => {
      const childGate = createDeferred<string>();
      let parentStep = 0;

      const parentModel = new MockLanguageModelV4({
        doStream: async () => {
          parentStep += 1;
          if (parentStep === 1) {
            return toolCallsResult([
              { toolCallId: "sync-short", toolName: "spawn-agent", input: { agent: "worker", prompt: "slow", mode: "sync" } },
            ]);
          }
          return textResult("resumed after short window");
        },
      });
      const childModel = new MockLanguageModelV4({
        doStream: async () => createHeldTextResult(childGate),
      });

      const runtime = createAgentRuntime({
        agent: {
          model: parentModel,
          builtinTools: false,
          subagents: [{ name: "worker", description: "worker" }],
        },
        persistence: memoryPersistence(),
        human: { askUser: false },
        suspend: { memoryWindow: "30ms" },
        prepareTurn: (ctx) => ({
          ...(ctx.subagent !== undefined ? { model: childModel } : {}),
        }),
      });

      try {
        await runtime.enqueue("short-window-parent", { text: "go" });
        const suspended = await waitUntilSuspended(runtime, "short-window-parent");
        expect(suspended.metadata?.suspended?.reason).toBe("awaiting-subagent");
        childGate.resolve("slow done");

        await vi.waitFor(async () => {
          const last = foldMessagesById(await runtime.readLedger("short-window-parent")).at(-1);
          expect(last?.metadata?.status).toBe("completed");
          expect(last?.parts.some((p) => p.type === "text" && p.text === "resumed after short window")).toBe(true);
        });
      } finally {
        childGate.resolve("cleanup");
      }
    });

    it("跨实例恢复：runtime1 挂起后由同库 runtime2 经 notifySubagentSettled 与 takeOver 结清并答复", async () => {
      async function runCrossInstance(trigger: "notify" | "takeOver"): Promise<void> {
        const persistence = memoryPersistence();
        const arb = sharedArbitration();
        const parentId = `cross-parent-${trigger}`;
        const childGate = createDeferred<string>();
        const childStarted = createDeferred<void>();

        let runtime1Ref: AgentRuntime | undefined;
        let step1 = 0;
        const parentModel1 = new MockLanguageModelV4({
          doStream: async () => {
            step1 += 1;
            if (step1 === 1) {
              return toolCallsResult([
                { toolCallId: "cross-call", toolName: "spawn-agent", input: { agent: "worker", prompt: "work", mode: "sync" } },
              ]);
            }
            return textResult("unexpected resume on runtime1");
          },
        });
        const childModel = new MockLanguageModelV4({
          doStream: async () => createHeldTextResult(childGate, childStarted, 60, 15),
        });

        // 模拟 runtime1 派发子会话后崩溃/未发出唤醒通知，由 runtime2 接手恢复。
        const dispatcher1: SubagentDispatcher = {
          async launchChild(link, input) {
            await runtime1Ref?.enqueue(link.childConversationId, input);
          },
          notifyParent: () => Promise.resolve(),
          stopChild: async (childId, reason) => {
            await runtime1Ref?.abort(childId, reason);
          },
        };

        const runtime1 = createAgentRuntime({
          agent: {
            model: parentModel1,
            builtinTools: false,
            subagents: [{ name: "worker", description: "worker" }],
          },
          persistence,
          arbitration: arb.forNode("node-1"),
          human: { askUser: false },
          suspend: { memoryWindow: 0 },
          subagentDispatcher: dispatcher1,
          prepareTurn: (ctx) => ({
            ...(ctx.subagent !== undefined ? { model: childModel } : {}),
          }),
        });
        runtime1Ref = runtime1;

        await runtime1.enqueue(parentId, { text: "dispatch" });
        await waitUntilSuspended(runtime1, parentId);
        await childStarted.promise;

        const linksBefore = await runtime1.listSubagents(parentId);
        const childId = linksBefore[0]?.childConversationId ?? "";
        expect(childId.length).toBeGreaterThan(0);

        childGate.resolve(`finished-for-${trigger}`);
        await vi.waitFor(async () => {
          const links = await runtime1.listSubagents(parentId);
          expect(links[0]?.status).toBe("completed");
        });

        let resumedOnRuntime2 = false;
        const parentModel2 = new MockLanguageModelV4({
          doStream: async (options) => {
            resumedOnRuntime2 = true;
            const out = extractToolOutputs(options.prompt).find((item) => item.toolCallId === "cross-call");
            const summary = getStringField(out?.value, "summary") ?? "";
            return textResult(`runtime2 resumed: ${summary}`);
          },
        });

        const runtime2 = createAgentRuntime({
          agent: {
            model: parentModel2,
            builtinTools: false,
            subagents: [{ name: "worker", description: "worker" }],
          },
          persistence,
          arbitration: arb.forNode("node-2"),
          human: { askUser: false },
          suspend: { memoryWindow: 0 },
          prepareTurn: () => ({}),
        });

        if (trigger === "notify") {
          await runtime2.notifySubagentSettled(parentId, childId);
        } else {
          await runtime2.takeOver([parentId]);
        }

        await vi.waitFor(async () => {
          const last = foldMessagesById(await runtime2.readLedger(parentId)).at(-1);
          expect(last?.metadata?.status).toBe("completed");
          expect(last?.parts.some((p) => p.type === "text" && p.text === `runtime2 resumed: finished-for-${trigger}`)).toBe(true);
        });
        expect(resumedOnRuntime2).toBe(true);
      }

      await runCrossInstance("notify");
      await runCrossInstance("takeOver");
    });

    it("同一步两条齐活的子代理调用经 alsoSettle 一次性结清并汇总 data-subagent-ref 与 subagentUsage", async () => {
      const persistence = memoryPersistence();
      const parentId = "also-settle-parent";
      const gateA = createDeferred<string>();
      const gateB = createDeferred<string>();
      let runtimeRef: AgentRuntime | undefined;
      let parentDoStreamCalls = 0;

      const dispatcher: SubagentDispatcher = {
        async launchChild(link, input) {
          await runtimeRef?.enqueue(link.childConversationId, input);
        },
        // 暂缓自动唤醒，等两条子会话都齐活后一次性触发唤醒以验证 alsoSettle。
        notifyParent: () => Promise.resolve(),
        stopChild: async (childId, reason) => {
          await runtimeRef?.abort(childId, reason);
        },
      };

      const parentModel = new MockLanguageModelV4({
        doStream: async (options) => {
          parentDoStreamCalls += 1;
          if (parentDoStreamCalls === 1) {
            return toolCallsResult([
              { toolCallId: "call-a", toolName: "spawn-agent", input: { agent: "worker", prompt: "A", mode: "sync" } },
              { toolCallId: "call-b", toolName: "spawn-agent", input: { agent: "worker", prompt: "B", mode: "sync" } },
            ]);
          }
          const outputs = extractToolOutputs(options.prompt);
          const sumA = getStringField(outputs.find((o) => o.toolCallId === "call-a")?.value, "summary") ?? "";
          const sumB = getStringField(outputs.find((o) => o.toolCallId === "call-b")?.value, "summary") ?? "";
          return textResult(`merged:${sumA}|${sumB}`);
        },
      });

      const childModel = new MockLanguageModelV4({
        doStream: async (options) => {
          const text = extractUserText(options.prompt);
          if (text === "A") {
            return createHeldTextResult(gateA, undefined, 30, 10);
          }
          return createHeldTextResult(gateB, undefined, 70, 20);
        },
      });

      const runtime = createAgentRuntime({
        agent: {
          model: parentModel,
          builtinTools: false,
          subagents: [{ name: "worker", description: "worker" }],
        },
        persistence,
        human: { askUser: false },
        suspend: { memoryWindow: 0 },
        subagentDispatcher: dispatcher,
        prepareTurn: (ctx) => ({
          ...(ctx.subagent !== undefined ? { model: childModel } : {}),
        }),
      });
      runtimeRef = runtime;

      await runtime.enqueue(parentId, { text: "parallel spawn" });
      const suspended = await waitUntilSuspended(runtime, parentId);
      expect(suspended.metadata?.suspended?.callIds?.sort()).toEqual(["call-a", "call-b"]);

      gateA.resolve("done-A");
      gateB.resolve("done-B");
      await vi.waitFor(async () => {
        const links = await runtime.listSubagents(parentId);
        expect(links).toHaveLength(2);
        expect(links.every((link) => link.status === "completed")).toBe(true);
      });

      const links = await runtime.listSubagents(parentId);
      await runtime.notifySubagentSettled(parentId, links[0]?.childConversationId ?? "");

      await vi.waitFor(async () => {
        const last = foldMessagesById(await runtime.readLedger(parentId)).at(-1);
        expect(last?.metadata?.status).toBe("completed");
        expect(last?.parts.some((p) => p.type === "text" && p.text === "merged:done-A|done-B")).toBe(true);
      });

      // 只多跑了 1 次恢复轮（一次性结清两条，不是分两轮恢复）。
      expect(parentDoStreamCalls).toBe(2);

      const folded = foldMessagesById(await runtime.readLedger(parentId));
      const revised = folded.find((msg) => msg.id === suspended.id);
      const refs = revised?.parts.filter((part) => part.type === "data-subagent-ref") ?? [];
      expect(refs).toHaveLength(2);
      expect(revised?.metadata?.subagentUsage).toEqual({
        inputTokens: 100,
        outputTokens: 30,
        totalTokens: 130,
      });
    });

    it("语义解耦：awaiting-subagent 不断流且 compact 报 awaiting_subagent；审批中 spawn-agent 归 awaiting_human", async () => {
      // 场景 A：执行挂起态 awaiting-subagent。
      const childGate = createDeferred<string>();
      let stepA = 0;
      const parentModelA = new MockLanguageModelV4({
        doStream: async () => {
          stepA += 1;
          if (stepA === 1) {
            return toolCallsResult([
              { toolCallId: "sub-wait", toolName: "spawn-agent", input: { agent: "worker", prompt: "long", mode: "sync" } },
            ]);
          }
          return textResult("child done, stream closed");
        },
      });
      const childModelA = new MockLanguageModelV4({
        doStream: async () => createHeldTextResult(childGate),
      });

      const runtimeA = createAgentRuntime({
        agent: {
          model: parentModelA,
          builtinTools: false,
          subagents: [{ name: "worker", description: "worker" }],
        },
        persistence: memoryPersistence(),
        human: { askUser: false },
        suspend: { memoryWindow: 0 },
        prepareTurn: (ctx) => ({
          ...(ctx.subagent !== undefined ? { model: childModelA } : {}),
        }),
      });

      try {
        await runtimeA.enqueue("decouple-subagent", { text: "go" });
        await waitUntilSuspended(runtimeA, "decouple-subagent");

        // compact 必须明确拒绝为 awaiting_subagent，而非 awaiting_human。
        expect(await runtimeA.compact("decouple-subagent")).toEqual({
          status: "rejected",
          reason: "awaiting_subagent",
        });
        expect(await runtimeA.getActivity("decouple-subagent")).toEqual({
          active: true,
          local: false,
        });

        const frames: Frame[] = [];
        const gotActive = createDeferred<void>();
        const subscriberDone = (async () => {
          for await (const frame of runtimeA.subscribe("decouple-subagent", { follow: "turn" })) {
            frames.push(frame);
            if (frame.kind === "activity" && frame.active) {
              gotActive.resolve();
            }
          }
        })();

        await gotActive.promise;
        // 流在子会话仍在跑期间绝不提前断线。
        const closedResult: Promise<"closed"> = subscriberDone.then(() => "closed");
        const probe = await Promise.race([
          closedResult,
          new Promise<"still-open">((resolve) => setTimeout(() => resolve("still-open"), 50)),
        ]);
        expect(probe).toBe("still-open");

        childGate.resolve("released");
        await subscriberDone;
        expect(frames.at(-1)).toEqual({ kind: "activity", active: false });
      } finally {
        childGate.resolve("cleanup");
      }

      // 场景 B：审批中的 spawn-agent 仍归 awaiting_human。
      let stepB = 0;
      const parentModelB = new MockLanguageModelV4({
        doStream: async () => {
          stepB += 1;
          if (stepB === 1) {
            return toolCallsResult([
              { toolCallId: "sub-review", toolName: "spawn-agent", input: { agent: "worker", prompt: "guarded", mode: "sync" } },
            ]);
          }
          return textResult("approved and completed");
        },
      });
      const childModelB = new MockLanguageModelV4({
        doStream: async () => textResult("guarded worker ok"),
      });

      const runtimeB = createAgentRuntime({
        agent: {
          model: parentModelB,
          builtinTools: false,
          subagents: [{ name: "worker", description: "worker" }],
        },
        persistence: memoryPersistence(),
        human: { askUser: false },
        suspend: { memoryWindow: 0 },
        sessionFactory: (agentDef, opts) => {
          const baseSpawn = agentDef.tools?.["spawn-agent"];
          if (opts.subagentDepth === undefined && baseSpawn !== undefined) {
            return defaultSessionFactory(
              {
                ...agentDef,
                tools: {
                  ...agentDef.tools,
                  "spawn-agent": { ...baseSpawn, approval: "review" },
                },
              },
              opts,
            );
          }
          return defaultSessionFactory(agentDef, opts);
        },
        prepareTurn: (ctx) => ({
          ...(ctx.subagent !== undefined
            ? { model: childModelB }
            : { onApproval: (_input, info) => (info.toolName === "spawn-agent" ? "review" : "allow") }),
        }),
      });

      await runtimeB.enqueue("decouple-human", { text: "go" });
      const suspendedB = await waitUntilSuspended(runtimeB, "decouple-human");
      expect(pendingCallIds([suspendedB])).toEqual(["sub-review"]);
      expect(await runtimeB.listSubagents("decouple-human")).toEqual([]);
      expect(await runtimeB.compact("decouple-human")).toEqual({
        status: "rejected",
        reason: "awaiting_human",
      });

      const humanFrames: Frame[] = [];
      for await (const frame of runtimeB.subscribe("decouple-human", { follow: "turn" })) {
        humanFrames.push(frame);
      }
      expect(humanFrames.at(-1)).toEqual({ kind: "activity", active: false });

      expect(
        await runtimeB.submitDecision("decouple-human", "sub-review", {
          outcome: "allow",
          decidedBy: "reviewer-1",
        }),
      ).toBe(true);

      await vi.waitFor(async () => {
        const last = foldMessagesById(await runtimeB.readLedger("decouple-human")).at(-1);
        expect(last?.metadata?.status).toBe("completed");
        expect(last?.parts.some((p) => p.type === "text" && p.text === "approved and completed")).toBe(true);
      });
    });
  });

  describe("嵌套深度与整树并发闸门", () => {
    it("默认 maxDepth = 1 时即便 canSpawnAgents: true 的子会话也无 spawn-agent", async () => {
      const childTools: string[][] = [];
      const childSystems: string[] = [];
      let parentStep = 0;

      const parentModel = new MockLanguageModelV4({
        doStream: async () => {
          parentStep += 1;
          if (parentStep === 1) {
            return toolCallsResult([
              { toolCallId: "d1-call", toolName: "spawn-agent", input: { agent: "coordinator", prompt: "try nested" } },
            ]);
          }
          return textResult("done");
        },
      });
      const childModel = new MockLanguageModelV4({
        doStream: async (options) => {
          childTools.push(getToolNames(options));
          childSystems.push(systemTextOf(options.prompt));
          return textResult("no spawn tool");
        },
      });

      const runtime = createAgentRuntime({
        agent: {
          model: parentModel,
          builtinTools: false,
          subagents: [{ name: "coordinator", description: "wants to spawn", canSpawnAgents: true }],
        },
        persistence: memoryPersistence(),
        human: { askUser: false },
        prepareTurn: (ctx) => ({
          ...(ctx.subagent !== undefined ? { model: childModel } : {}),
        }),
      });

      await runtime.enqueue("depth1-root", { text: "go" });
      await waitIdle(runtime, "depth1-root");

      expect(childTools[0]).toEqual([]);
      expect(childSystems[0]).not.toContain("<available_subagents>");
    });

    it("maxDepth = 2 时仅 canSpawnAgents: true 可派生，叶子子代理与孙会话均无 spawn-agent", async () => {
      const toolsByRole = new Map<string, string[]>();
      let rootStep = 0;
      let coordStep = 0;

      const rootModel = new MockLanguageModelV4({
        doStream: async () => {
          rootStep += 1;
          if (rootStep === 1) {
            return toolCallsResult([
              { toolCallId: "r-coord", toolName: "spawn-agent", input: { agent: "coordinator", prompt: "coord", mode: "sync" } },
              { toolCallId: "r-leaf", toolName: "spawn-agent", input: { agent: "leaf", prompt: "leaf", mode: "sync" } },
            ]);
          }
          return textResult("depth2 ok");
        },
      });

      const coordModel = new MockLanguageModelV4({
        doStream: async (options) => {
          toolsByRole.set("coordinator", getToolNames(options));
          coordStep += 1;
          if (coordStep === 1) {
            return toolCallsResult([
              { toolCallId: "c-grand", toolName: "spawn-agent", input: { agent: "coordinator", prompt: "grandchild", mode: "sync" } },
            ]);
          }
          return textResult("coord done");
        },
      });

      const leafModel = new MockLanguageModelV4({
        doStream: async (options) => {
          toolsByRole.set("leaf", getToolNames(options));
          return textResult("leaf done");
        },
      });

      const grandchildModel = new MockLanguageModelV4({
        doStream: async (options) => {
          toolsByRole.set("grandchild", getToolNames(options));
          return textResult("grandchild done");
        },
      });

      const runtime = createAgentRuntime({
        agent: {
          model: rootModel,
          builtinTools: false,
          subagents: [
            { name: "coordinator", description: "can nest", canSpawnAgents: true },
            { name: "leaf", description: "cannot nest" },
          ],
          subagentLimits: { maxDepth: 2, maxConcurrent: 4 },
        },
        persistence: memoryPersistence(),
        human: { askUser: false },
        prepareTurn: (ctx) => {
          if (ctx.subagent === undefined) {
            return {};
          }
          if (ctx.subagent.depth === 2) {
            return { model: grandchildModel };
          }
          return {
            model: ctx.subagent.agentName === "coordinator" ? coordModel : leafModel,
          };
        },
      });

      await runtime.enqueue("depth2-root", { text: "go" });
      await vi.waitFor(async () => {
        const last = foldMessagesById(await runtime.readLedger("depth2-root")).at(-1);
        expect(last?.metadata?.status).toBe("completed");
      });

      expect(toolsByRole.get("coordinator")).toEqual([
        "spawn-agent",
        "message-agent",
        "wait-agent",
        "stop-agent",
        "list-agents",
      ]);
      expect(toolsByRole.get("leaf")).toEqual([]);
      expect(toolsByRole.get("grandchild")).toEqual([]);
    });

    it("maxConcurrent 按 rootConversationId 整树封顶且同一步并发 spawn-agent 不击穿上限", async () => {
      // 场景 1：同一步并发发出 3 个 async spawn-agent，maxConcurrent = 2 → 2 成功、1 拒绝。
      const persistence1 = memoryPersistence();
      const gate1 = createDeferred<string>();
      const toolOutputs1 = new Map<string, unknown>();
      let step1 = 0;

      const rootModel1 = new MockLanguageModelV4({
        doStream: async (options) => {
          for (const out of extractToolOutputs(options.prompt)) {
            toolOutputs1.set(out.toolCallId, out.value);
          }
          step1 += 1;
          if (step1 === 1) {
            return toolCallsResult([
              { toolCallId: "p1", toolName: "spawn-agent", input: { agent: "worker", prompt: "1", mode: "async" } },
              { toolCallId: "p2", toolName: "spawn-agent", input: { agent: "worker", prompt: "2", mode: "async" } },
              { toolCallId: "p3", toolName: "spawn-agent", input: { agent: "worker", prompt: "3", mode: "async" } },
            ]);
          }
          return textResult("race checked");
        },
      });
      const workerModel1 = new MockLanguageModelV4({
        doStream: async () => createHeldTextResult(gate1),
      });

      const runtime1 = createAgentRuntime({
        agent: {
          model: rootModel1,
          builtinTools: false,
          subagents: [{ name: "worker", description: "worker" }],
          subagentLimits: { maxConcurrent: 2 },
        },
        persistence: persistence1,
        human: { askUser: false },
        prepareTurn: (ctx) => ({
          ...(ctx.subagent !== undefined ? { model: workerModel1 } : {}),
        }),
      });

      try {
        await runtime1.enqueue("cap-race-root", { text: "go" });
        await waitIdle(runtime1, "cap-race-root");

        const results = [toolOutputs1.get("p1"), toolOutputs1.get("p2"), toolOutputs1.get("p3")];
        const errors = results.filter((item) => isRecord(item) && item.isError === true);
        const successes = results.filter((item) => isRecord(item) && item.isError !== true);
        expect(successes).toHaveLength(2);
        expect(errors).toHaveLength(1);
        expect(getStringField(errors[0], "content")).toContain("concurrent subagent limit reached (2/2)");
        expect(await persistence1.subagents?.countActiveByRoot("cap-race-root")).toBe(2);
      } finally {
        gate1.resolve("done");
        await waitIdle(runtime1, "cap-race-root");
      }

      // 场景 2：跨层整树计数（root → coord → worker 占用 2 槽，coord 再派发被拒绝）。
      const persistence2 = memoryPersistence();
      const gate2 = createDeferred<string>();
      const coordOutputs = new Map<string, unknown>();
      let rootStep2 = 0;
      let coordStep2 = 0;

      const rootModel2 = new MockLanguageModelV4({
        doStream: async () => {
          rootStep2 += 1;
          if (rootStep2 === 1) {
            return toolCallsResult([
              { toolCallId: "rc", toolName: "spawn-agent", input: { agent: "coordinator", prompt: "c", mode: "async" } },
            ]);
          }
          return textResult("tree cap checked");
        },
      });
      const coordModel2 = new MockLanguageModelV4({
        doStream: async (options) => {
          for (const out of extractToolOutputs(options.prompt)) {
            coordOutputs.set(out.toolCallId, out.value);
          }
          coordStep2 += 1;
          if (coordStep2 === 1) {
            return toolCallsResult([
              { toolCallId: "cw1", toolName: "spawn-agent", input: { agent: "worker", prompt: "w1", mode: "async" } },
            ]);
          }
          if (coordStep2 === 2) {
            return toolCallsResult([
              { toolCallId: "cw2", toolName: "spawn-agent", input: { agent: "worker", prompt: "w2", mode: "async" } },
            ]);
          }
          return createHeldTextResult(gate2);
        },
      });
      const workerModel2 = new MockLanguageModelV4({
        doStream: async () => createHeldTextResult(gate2),
      });

      const runtime2 = createAgentRuntime({
        agent: {
          model: rootModel2,
          builtinTools: false,
          subagents: [
            { name: "coordinator", description: "coordinator", canSpawnAgents: true },
            { name: "worker", description: "worker" },
          ],
          subagentLimits: { maxDepth: 2, maxConcurrent: 2 },
        },
        persistence: persistence2,
        human: { askUser: false },
        prepareTurn: (ctx) => {
          if (ctx.subagent === undefined) {
            return {};
          }
          return {
            model: ctx.subagent.agentName === "coordinator" ? coordModel2 : workerModel2,
          };
        },
      });

      try {
        await runtime2.enqueue("cap-tree-root", { text: "go" });
        await vi.waitFor(() => {
          expect(coordOutputs.has("cw2")).toBe(true);
        });
        expect(isRecord(coordOutputs.get("cw1")) && coordOutputs.get("cw1") !== null).toBe(true);
        expect(getStringField(coordOutputs.get("cw1"), "status")).toBe("running");
        const secondAttempt = coordOutputs.get("cw2");
        expect(isRecord(secondAttempt) && secondAttempt.isError === true).toBe(true);
        expect(getStringField(secondAttempt, "content")).toContain("concurrent subagent limit reached (2/2)");
        expect(await persistence2.subagents?.countActiveByRoot("cap-tree-root")).toBe(2);
      } finally {
        gate2.resolve("done");
      }
    });
  });

  describe("级联 abort、recover() 孤儿子收口与 forkContext", () => {
    it("abort(parentId) 在活跃态递归中止多层活跃子会话并标 aborted", async () => {
      const persistence = memoryPersistence();
      const coordStarted = createDeferred<void>();
      const grandStarted = createDeferred<void>();
      let coordAborted = false;
      let grandAborted = false;
      let rootStep = 0;
      let coordStep = 0;

      const rootModel = new MockLanguageModelV4({
        doStream: async (options) => {
          rootStep += 1;
          if (rootStep === 1) {
            return toolCallsResult([
              { toolCallId: "root-c", toolName: "spawn-agent", input: { agent: "coordinator", prompt: "c", mode: "async" } },
            ]);
          }
          await grandStarted.promise;
          return createAbortAwareTextResult(options.abortSignal);
        },
      });

      const coordModel = new MockLanguageModelV4({
        doStream: async (options) => {
          coordStep += 1;
          if (coordStep === 1) {
            return toolCallsResult([
              { toolCallId: "coord-g", toolName: "spawn-agent", input: { agent: "worker", prompt: "g", mode: "async" } },
            ]);
          }
          options.abortSignal?.addEventListener("abort", () => {
            coordAborted = true;
          }, { once: true });
          return createAbortAwareTextResult(options.abortSignal, coordStarted);
        },
      });

      const grandModel = new MockLanguageModelV4({
        doStream: async (options) => {
          options.abortSignal?.addEventListener("abort", () => {
            grandAborted = true;
          }, { once: true });
          return createAbortAwareTextResult(options.abortSignal, grandStarted);
        },
      });

      const runtime = createAgentRuntime({
        agent: {
          model: rootModel,
          builtinTools: false,
          subagents: [
            { name: "coordinator", description: "coordinator", canSpawnAgents: true },
            { name: "worker", description: "worker" },
          ],
          subagentLimits: { maxDepth: 2, maxConcurrent: 4 },
        },
        persistence,
        human: { askUser: false },
        prepareTurn: (ctx) => {
          if (ctx.subagent === undefined) {
            return {};
          }
          return {
            model: ctx.subagent.agentName === "coordinator" ? coordModel : grandModel,
          };
        },
      });

      await runtime.enqueue("abort-tree-root", { text: "go" });
      await coordStarted.promise;
      await grandStarted.promise;

      expect(await runtime.abort("abort-tree-root", "stop tree")).toBe(true);

      await vi.waitFor(async () => {
        expect(coordAborted).toBe(true);
        expect(grandAborted).toBe(true);
        expect(await persistence.subagents?.countActiveByRoot("abort-tree-root")).toBe(0);
      });

      const rootLinks = await runtime.listSubagents("abort-tree-root");
      expect(rootLinks[0]?.status).toBe("aborted");
      const grandLinks = await runtime.listSubagents(rootLinks[0]?.childConversationId ?? "");
      expect(grandLinks[0]?.status).toBe("aborted");
    });

    it("父已挂起时 abort(parentId) 仍级联中止活跃子会话并返回 true", async () => {
      const persistence = memoryPersistence();
      const childStarted = createDeferred<void>();
      let childAborted = false;
      let parentStep = 0;

      const parentModel = new MockLanguageModelV4({
        doStream: async () => {
          parentStep += 1;
          if (parentStep === 1) {
            return toolCallsResult([
              { toolCallId: "susp-spawn", toolName: "spawn-agent", input: { agent: "worker", prompt: "w", mode: "sync" } },
            ]);
          }
          return textResult("woke after abort");
        },
      });
      const childModel = new MockLanguageModelV4({
        doStream: async (options) => {
          options.abortSignal?.addEventListener("abort", () => {
            childAborted = true;
          }, { once: true });
          return createAbortAwareTextResult(options.abortSignal, childStarted);
        },
      });

      const runtime = createAgentRuntime({
        agent: {
          model: parentModel,
          builtinTools: false,
          subagents: [{ name: "worker", description: "worker" }],
        },
        persistence,
        human: { askUser: false },
        suspend: { memoryWindow: 0 },
        prepareTurn: (ctx) => ({
          ...(ctx.subagent !== undefined ? { model: childModel } : {}),
        }),
      });

      await runtime.enqueue("abort-suspended-parent", { text: "go" });
      await waitUntilSuspended(runtime, "abort-suspended-parent");
      await childStarted.promise;

      expect(await runtime.abort("abort-suspended-parent", "cancel while suspended")).toBe(true);

      await vi.waitFor(async () => {
        expect(childAborted).toBe(true);
        const links = await runtime.listSubagents("abort-suspended-parent");
        expect(links[0]?.status).toBe("aborted");
      });
    });

    it("recover() 补孤儿子会话中断标记、将 SubagentLink 置 aborted 并自动唤醒等待中的父会话", async () => {
      const persistence = memoryPersistence();
      const parentId = "recover-parent";
      const childId = "recover-child";
      const callId = "call-orphan-wait";

      // 预置崩溃现场：父会话挂起在 spawn-agent，子会话账本留一条未完成用户消息，SubagentLink 为 running。
      const parentUser: RunkoUIMessage = {
        id: "pu-1",
        role: "user",
        parts: [{ type: "text", text: "delegate task" }],
      };
      const parentSuspended: RunkoUIMessage = {
        id: "pa-1",
        role: "assistant",
        parts: [
          { type: "step-start" },
          {
            type: "tool-spawn-agent",
            toolCallId: callId,
            state: "input-available",
            input: { agent: "worker", prompt: "do work", mode: "sync" },
          },
        ],
        metadata: {
          turn: 1,
          usage: {},
          status: "suspended",
          suspended: { callIds: [callId], reason: "awaiting-subagent" },
        },
      };
      await persistence.ledger.append({ conversationId: parentId, seq: 1, message: parentUser, ts: 100 });
      await persistence.ledger.append({ conversationId: parentId, seq: 2, message: parentSuspended, ts: 101 });

      const childUser: RunkoUIMessage = {
        id: "cu-1",
        role: "user",
        parts: [{ type: "text", text: "do work" }],
      };
      await persistence.ledger.append({ conversationId: childId, seq: 1, message: childUser, ts: 102 });

      const link: SubagentLink = {
        childConversationId: childId,
        parentConversationId: parentId,
        rootConversationId: parentId,
        parentCallId: callId,
        agentName: "worker",
        depth: 1,
        status: "running",
        createdAt: 102,
      };
      await persistence.subagents?.create(link);

      let settledStatusSeen = "";
      const parentModel = new MockLanguageModelV4({
        doStream: async (options) => {
          const out = extractToolOutputs(options.prompt).find((item) => item.toolCallId === callId);
          settledStatusSeen = getStringField(out?.value, "status") ?? "";
          return textResult(`recovered status=${settledStatusSeen}`);
        },
      });

      const runtime = createAgentRuntime({
        agent: {
          model: parentModel,
          builtinTools: false,
          subagents: [{ name: "worker", description: "worker" }],
        },
        persistence,
        arbitration: createArbitrationWithStale([childId]),
        human: { askUser: false },
        suspend: { memoryWindow: 0 },
        prepareTurn: () => ({}),
      });

      const rec = await runtime.recover();
      expect(rec).toEqual({ scanned: 1, recovered: 1 });

      // 子会话补中断标记。
      const childLedger = await runtime.readLedger(childId);
      const childTail = foldMessagesById(childLedger).at(-1);
      expect(childTail?.metadata?.status).toBe("interrupted");
      expect(childTail?.metadata?.error?.message).toBe(ABORT_REASON_SHUTDOWN);

      // SubagentLink 置 aborted 且父会话被自动唤醒完成收尾。
      await vi.waitFor(async () => {
        const links = await runtime.listSubagents(parentId);
        expect(links[0]?.status).toBe("aborted");
        const parentTail = foldMessagesById(await runtime.readLedger(parentId)).at(-1);
        expect(parentTail?.metadata?.status).toBe("completed");
        expect(parentTail?.parts.some((p) => p.type === "text" && p.text === "recovered status=aborted")).toBe(true);
      });
      expect(settledStatusSeen).toBe("aborted");
    });

    it("forkContext: true 子会话看到父活跃历史且剥离父轮 usage/subagentUsage；buildForkedPrefix 裁掉尾部悬空调用", async () => {
      const persistence = memoryPersistence();
      const parentId = "fork-parent";

      // 预置父第 1 轮历史（带 usage / subagentUsage / turn / durationMs 等元数据）。
      await persistence.ledger.append({
        conversationId: parentId,
        seq: 1,
        message: { id: "fu-1", role: "user", parts: [{ type: "text", text: "secret token is 42" }] },
        ts: 100,
      });
      await persistence.ledger.append({
        conversationId: parentId,
        seq: 2,
        message: {
          id: "fa-1",
          role: "assistant",
          parts: [{ type: "text", text: "understood, 42 saved" }],
          metadata: {
            turn: 1,
            usage: { inputTokens: 200, outputTokens: 20, totalTokens: 220 },
            subagentUsage: { inputTokens: 50, outputTokens: 5, totalTokens: 55 },
            durationMs: 1234,
            toolDurationMs: 100,
            lastStepInputTokens: 200,
          },
        },
        ts: 101,
      });

      let childPromptJson = "";
      let parentStep = 0;
      const parentModel = new MockLanguageModelV4({
        doStream: async () => {
          parentStep += 1;
          if (parentStep === 1) {
            return toolCallsResult([
              {
                toolCallId: "fork-call",
                toolName: "spawn-agent",
                input: { agent: "worker", prompt: "recall the token", mode: "sync", forkContext: true },
              },
            ]);
          }
          return textResult("fork done");
        },
      });
      const childModel = new MockLanguageModelV4({
        doStream: async (options) => {
          childPromptJson = JSON.stringify(options.prompt);
          return textResult("saw 42");
        },
      });

      const runtime = createAgentRuntime({
        agent: {
          model: parentModel,
          builtinTools: false,
          subagents: [{ name: "worker", description: "worker" }],
        },
        persistence,
        human: { askUser: false },
        prepareTurn: (ctx) => ({
          ...(ctx.subagent !== undefined ? { model: childModel } : {}),
        }),
      });

      await runtime.enqueue(parentId, { text: "fork now" });
      await waitIdle(runtime, parentId);

      // 子模型确实看到父活跃历史。
      expect(childPromptJson).toContain("secret token is 42");
      expect(childPromptJson).toContain("understood, 42 saved");

      const childId = (await runtime.listSubagents(parentId))[0]?.childConversationId ?? "";
      const childLedger = foldMessagesById(await runtime.readLedger(childId));
      const copiedAssistant = childLedger.find((msg) => msg.id === "fa-1");
      expect(copiedAssistant).toBeDefined();
      expect(copiedAssistant?.metadata?.usage).toBeUndefined();
      expect(copiedAssistant?.metadata?.subagentUsage).toBeUndefined();
      expect(copiedAssistant?.metadata?.turn).toBeUndefined();
      expect(copiedAssistant?.metadata?.durationMs).toBeUndefined();
      expect(copiedAssistant?.metadata?.toolDurationMs).toBeUndefined();
      expect(copiedAssistant?.metadata?.lastStepInputTokens).toBeUndefined();

      // buildForkedPrefix 必须裁掉尾部悬空工具调用消息。
      const withDangling: RunkoUIMessage[] = [
        { id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] },
        {
          id: "a1",
          role: "assistant",
          parts: [{ type: "text", text: "hello" }],
          metadata: {
            turn: 1,
            usage: { inputTokens: 10, outputTokens: 2 },
            subagentUsage: { inputTokens: 3, outputTokens: 1 },
            suspended: { callIds: ["old"] },
            handedOver: { callIds: ["old"] },
          },
        },
        {
          id: "a-dangling",
          role: "assistant",
          parts: [
            { type: "step-start" },
            {
              type: "tool-spawn-agent",
              toolCallId: "dangling-1",
              state: "input-available",
              input: { agent: "worker", prompt: "pending" },
            },
          ],
          metadata: { status: "suspended", suspended: { callIds: ["dangling-1"], reason: "awaiting-subagent" } },
        },
      ];
      const pruned = buildForkedPrefix(withDangling);
      expect(pruned.map((msg) => msg.id)).toEqual(["u1", "a1"]);
      expect(pruned[1]?.metadata).toBeUndefined();
    });
  });
});
