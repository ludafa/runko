/**
 * `@runko/agent` 上下文压缩集成用例：
 * - `buildResumeState` 读侧按最新检查点切片与 `messagesToPersist` 对齐（验收 #5）
 * - `TurnPreparation.compaction` 按轮覆盖
 * - `runtime.compact()` 压完即停、压完即续（`continueWith` 复用归属）、空会话跳过、
 *   各种并发/状态拒绝（busy / held_by_other / awaiting_human / unfinished / shutting_down）、
 *   压缩中 abort 零污染、hooks 事件上报。
 */
import type { AgentDefinition, CompactionResult, RunkoUIMessage } from "@runko/core";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import type { Arbitration, Frame, OwnershipInfo } from "../src/index.js";
import { createAgentRuntime, memoryPersistence } from "../src/index.js";
import { buildResumeState } from "../src/runtime/turn.js";
import type { DrivenSession, SessionFactory } from "../src/runtime/session-factory.js";

function usageOf(inputTokens = 100) {
  return {
    inputTokens: { total: inputTokens, noCache: inputTokens, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 10, text: 10, reasoning: undefined },
  } as const;
}

function textStream(text: string, inputTokens = 100) {
  return simulateReadableStream({
    chunks: [
      { type: "stream-start" as const, warnings: [] },
      { type: "text-start" as const, id: "t1" },
      { type: "text-delta" as const, id: "t1", delta: text },
      { type: "text-end" as const, id: "t1" },
      { type: "finish" as const, finishReason: { unified: "stop" as const, raw: undefined }, usage: usageOf(inputTokens) },
    ],
    initialDelayInMs: null,
    chunkDelayInMs: null,
  });
}

function isSummaryPrompt(prompt: readonly { role: string; content: unknown }[]): boolean {
  const last = prompt.at(-1);
  if (last?.role !== "user") {
    return false;
  }
  const text =
    typeof last.content === "string"
      ? last.content
      : Array.isArray(last.content)
        ? last.content.map((p) => (typeof p === "object" && p !== null && "text" in p ? String(p.text) : "")).join("\n")
        : "";
  return text.includes("Summarize the earlier conversation");
}

function remoteArbitration(holder: string): Arbitration {
  return {
    acquire: () => Promise.resolve({ ok: false, reason: "busy", holder }),
    inspect: (): Promise<OwnershipInfo> => Promise.resolve({ held: true, holder }),
    listStale: () => Promise.resolve([]),
    clearStale: () => Promise.resolve(),
  };
}

async function waitIdle(runtime: ReturnType<typeof createAgentRuntime>, conversationId: string): Promise<void> {
  await vi.waitFor(async () => {
    expect((await runtime.getActivity(conversationId)).active).toBe(false);
  });
}

describe("@runko/agent compaction", () => {
  it("buildResumeState 基于全量账本算 turn/createdAt，但 messages 仅保留最新检查点后的活跃视图（验收 #5）", () => {
    const u1: RunkoUIMessage = { id: "u1", role: "user", parts: [{ type: "text", text: "r1" }] };
    const a1: RunkoUIMessage = {
      id: "a1",
      role: "assistant",
      parts: [{ type: "text", text: "r1 reply" }],
      metadata: { turn: 1, status: "completed" },
    };
    const cp: RunkoUIMessage = {
      id: "cp1",
      role: "user",
      parts: [{ type: "text", text: "summary 1" }],
      metadata: {
        compaction: {
          upToMessageId: "a1",
          trigger: "manual",
          summarizedMessageCount: 2,
          tokensBefore: 1000,
          tokensAfter: 100,
          durationMs: 20,
        },
      },
    };
    const u2: RunkoUIMessage = { id: "u2", role: "user", parts: [{ type: "text", text: "r2" }] };

    const state = buildResumeState("conv-1", [
      { conversationId: "conv-1", seq: 1, message: u1, ts: 111 },
      { conversationId: "conv-1", seq: 2, message: a1, ts: 112 },
      { conversationId: "conv-1", seq: 3, message: cp, ts: 113 },
      { conversationId: "conv-1", seq: 4, message: u2, ts: 114 },
    ]);

    expect(state.turn).toBe(1);
    expect(state.createdAt).toBe(111);
    expect(state.messages.map((m) => m.id)).toEqual(["cp1", "u2"]);
  });

  it("runtime.compact() 支持压完即停、hooks 上报、以及后续轮不重写旧消息（验收 #5）", async () => {
    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        if (isSummaryPrompt(prompt)) {
          return { stream: textStream("manual summary with migration paths", 100) };
        }
        return { stream: textStream("assistant answer", 100) };
      },
    });
    const persistence = memoryPersistence();
    const hookEvents: string[] = [];

    const runtime = createAgentRuntime({
      agent: { model } satisfies AgentDefinition,
      persistence,
      prepareTurn: () => ({ compaction: { contextWindow: 100_000, mode: "manual" } }),
      hooks: {
        onCompactionStarted: (e) => hookEvents.push(`started:${e.trigger}`),
        onCompactionCompleted: (e) => hookEvents.push(`completed:${e.trigger}`),
        onCompactionFailed: (e) => hookEvents.push(`failed:${e.trigger}`),
      },
    });

    // 空会话跳过
    const empty = await runtime.compact("c1");
    expect(empty).toEqual({ status: "skipped", reason: "nothing_to_compact" });

    // 先跑一轮
    await runtime.enqueue("c1", { text: "round 1" });
    await waitIdle(runtime, "c1");
    const seqBefore = (await runtime.readLedger("c1")).map((r) => r.seq);
    expect(seqBefore).toEqual([1, 2]);

    // 手动压缩（压完即停）
    const frames: Frame[] = [];
    const ac = new AbortController();
    const subDone = (async () => {
      for await (const frame of runtime.subscribe("c1", { after: 2, follow: "forever", signal: ac.signal })) {
        frames.push(frame);
        if (frame.kind === "activity" && !frame.active && frames.some((f) => f.kind === "message")) {
          ac.abort();
        }
      }
    })();

    const outcome = await runtime.compact("c1", { instructions: "keep migration paths" });
    await vi.waitFor(() => {
      expect(frames.some((f) => f.kind === "message" && f.message.metadata?.compaction?.trigger === "manual")).toBe(true);
    });
    ac.abort();
    await subDone;

    expect(outcome.status).toBe("compacted");
    if (outcome.status === "compacted") {
      expect(outcome.continued).toBeUndefined();
      expect(outcome.entry?.metadata?.compaction?.instructions).toBe("keep migration paths");
    }
    expect(hookEvents).toEqual(["started:manual", "completed:manual"]);

    // 紧接着再跑一轮：全量账本按序追加，绝不重写旧消息
    await runtime.enqueue("c1", { text: "round 2" });
    await waitIdle(runtime, "c1");
    const finalLedger = await runtime.readLedger("c1");
    expect(finalLedger.map((r) => r.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(finalLedger[2]?.message.metadata?.compaction?.trigger).toBe("manual");
    expect(finalLedger[3]?.message.role).toBe("user");
    expect(finalLedger[4]?.message.metadata?.turn).toBe(2);
  });

  it("runtime.compact() 携带 continueWith 时复用归属直接发起下一轮", async () => {
    const seenPrompts: string[] = [];
    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        if (isSummaryPrompt(prompt)) {
          return { stream: textStream("summary keeps oauth notes", 80) };
        }
        seenPrompts.push(JSON.stringify(prompt));
        return { stream: textStream("continued reply", 80) };
      },
    });
    const runtime = createAgentRuntime({
      agent: { model },
      prepareTurn: () => ({ compaction: { contextWindow: 100_000, mode: "manual" } }),
    });

    await runtime.enqueue("c2", { text: "oauth issue" });
    await waitIdle(runtime, "c2");

    const outcome = await runtime.compact("c2", {
      instructions: "oauth",
      continueWith: { text: "write unit tests now" },
    });
    expect(outcome.status).toBe("compacted");
    if (outcome.status === "compacted") {
      expect(outcome.continued).toEqual({ mode: "started" });
    }
    await waitIdle(runtime, "c2");

    const ledger = await runtime.readLedger("c2");
    expect(ledger.map((r) => r.message.role)).toEqual(["user", "assistant", "user", "user", "assistant"]);
    expect(ledger[2]?.message.metadata?.compaction?.trigger).toBe("manual");
    expect(seenPrompts.at(-1)).toContain("summary keeps oauth notes");
    expect(seenPrompts.at(-1)).toContain("write unit tests now");
  });

  it("拒绝运行中、held_by_other、awaiting_human、unfinished 与 shutting_down 状态下的压缩", async () => {
    // 1) held_by_other
    const remoteRuntime = createAgentRuntime({
      agent: { model: "test/m" },
      arbitration: remoteArbitration("http://other-node:3900"),
      prepareTurn: () => ({}),
    });
    expect(await remoteRuntime.compact("c-remote")).toEqual({
      status: "rejected",
      reason: "held_by_other",
      holder: "http://other-node:3900",
    });

    // 2) awaiting_human
    const persistenceWaiting = memoryPersistence();
    await persistenceWaiting.ledger.append({
      conversationId: "c-wait",
      seq: 1,
      ts: 1,
      message: {
        id: "a-wait",
        role: "assistant",
        parts: [
          {
            type: "tool-ask-user",
            toolCallId: "q1",
            state: "input-available",
            input: { question: "continue?" },
          },
        ],
        metadata: { turn: 1, status: "suspended", suspended: { callIds: ["q1"] } },
      },
    });
    const waitRuntime = createAgentRuntime({
      agent: { model: "test/m" },
      persistence: persistenceWaiting,
      prepareTurn: () => ({}),
    });
    expect(await waitRuntime.compact("c-wait")).toEqual({ status: "rejected", reason: "awaiting_human" });

    // 3) unfinished (handed-over)
    const persistenceHo = memoryPersistence();
    await persistenceHo.ledger.append({
      conversationId: "c-ho",
      seq: 1,
      ts: 1,
      message: {
        id: "a-ho",
        role: "assistant",
        parts: [{ type: "step-start" }],
        metadata: { turn: 1, status: "handed-over", handedOver: { callIds: [] } },
      },
    });
    const hoRuntime = createAgentRuntime({
      agent: { model: "test/m" },
      persistence: persistenceHo,
      prepareTurn: () => ({}),
    });
    expect(await hoRuntime.compact("c-ho")).toEqual({ status: "rejected", reason: "unfinished" });

    // 4) busy + shutting_down + abort during compact
    let releaseCompact: (() => void) | undefined;
    const factory: SessionFactory = (_agent, opts) => {
      const session: DrivenSession = {
        async *stream() {
          await new Promise<void>(() => undefined);
          return { finalResponse: "", usage: {} };
        },
        toJSON: () => opts.resume ?? { id: "s", turn: 0, messages: [], createdAt: 0 },
        compact: ({ signal } = {}): Promise<CompactionResult> =>
          new Promise<CompactionResult>((resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
            releaseCompact = () =>
              resolve({
                compacted: true,
                entry: {
                  id: "cp-x",
                  role: "user",
                  parts: [{ type: "text", text: "sum" }],
                  metadata: {
                    compaction: {
                      upToMessageId: "u1",
                      trigger: "manual",
                      summarizedMessageCount: 1,
                      tokensBefore: 10,
                      tokensAfter: 5,
                      durationMs: 1,
                    },
                  },
                },
                tokensBefore: 10,
                tokensAfter: 5,
                summarizedMessageCount: 1,
                durationMs: 1,
              });
          }),
      };
      return session;
    };

    const persistenceBusy = memoryPersistence();
    await persistenceBusy.ledger.append({
      conversationId: "c-abort",
      seq: 1,
      ts: 1,
      message: { id: "u1", role: "user", parts: [{ type: "text", text: "hello" }] },
    });
    const abortRuntime = createAgentRuntime({
      agent: { model: "test/m" },
      persistence: persistenceBusy,
      sessionFactory: factory,
      prepareTurn: () => ({}),
    });

    const compactPromise = abortRuntime.compact("c-abort");
    await vi.waitFor(async () => {
      expect((await abortRuntime.getActivity("c-abort")).active).toBe(true);
    });
    expect(await abortRuntime.compact("c-abort")).toEqual({ status: "rejected", reason: "busy" });
    expect(await abortRuntime.abort("c-abort")).toBe(true);

    const abortedOutcome = await compactPromise;
    expect(abortedOutcome.status).toBe("failed");
    expect((await abortRuntime.readLedger("c-abort")).map((r) => r.seq)).toEqual([1]);
    expect(typeof releaseCompact).toBe("function");
    releaseCompact?.();
    expect((await abortRuntime.readLedger("c-abort")).map((r) => r.seq)).toEqual([1]);

    await abortRuntime.shutdown();
    expect(await abortRuntime.compact("c-abort")).toEqual({ status: "rejected", reason: "shutting_down" });
  });

  it("自动压缩进行中晚连的 subscribe() 能立即收到 started 状态帧", async () => {
    let releaseSummary: (() => void) | undefined;
    const summaryStarted = new Promise<void>((resolve) => {
      releaseSummary = resolve;
    });
    let allowFinish: (() => void) | undefined;
    const finishGate = new Promise<void>((resolve) => {
      allowFinish = resolve;
    });

    const factory: SessionFactory = (_agent, opts) => {
      const messages: RunkoUIMessage[] = [...(opts.resume?.messages ?? [])];
      const session: DrivenSession = {
        async *stream(input) {
          messages.push({ id: "u1", role: "user", parts: [{ type: "text", text: input }] });
          yield {
            type: "data-compaction-status",
            id: "cmp-live",
            data: { compactionId: "cmp-live", phase: "started", trigger: "auto", tokensBefore: 5000 },
            transient: true,
          };
          releaseSummary?.();
          await finishGate;
          const checkpoint: RunkoUIMessage = {
            id: "cp-live",
            role: "user",
            parts: [{ type: "text", text: "auto summary" }],
            metadata: {
              compaction: {
                upToMessageId: "u1",
                trigger: "auto",
                summarizedMessageCount: 1,
                tokensBefore: 5000,
                tokensAfter: 500,
                durationMs: 10,
              },
            },
          };
          messages.push(checkpoint);
          yield {
            type: "data-compaction-status",
            id: "cmp-live",
            data: { compactionId: "cmp-live", phase: "completed", trigger: "auto", tokensBefore: 5000, tokensAfter: 500, durationMs: 10 },
            transient: true,
          };
          yield { type: "start", messageId: "a1" };
          yield { type: "text-start", id: "t1" };
          yield { type: "text-delta", id: "t1", delta: "done" };
          yield { type: "text-end", id: "t1" };
          yield { type: "finish", finishReason: "stop" };
          messages.push({
            id: "a1",
            role: "assistant",
            parts: [{ type: "text", text: "done" }],
            metadata: { turn: 1, status: "completed" },
          });
          yield { type: "message-metadata", messageMetadata: { turn: 1, usage: {}, status: "completed" } };
          return { finalResponse: "done", usage: {} };
        },
        toJSON: () => ({ id: "c-late", turn: 1, messages, createdAt: 1 }),
      };
      return session;
    };

    const runtime = createAgentRuntime({
      agent: { model: "test/m" },
      sessionFactory: factory,
      prepareTurn: () => ({}),
    });

    await runtime.enqueue("c-late", { text: "trigger auto compaction" });
    await summaryStarted;

    const frames: Frame[] = [];
    const ac = new AbortController();
    const subDone = (async () => {
      for await (const frame of runtime.subscribe("c-late", { after: 0, follow: "turn", signal: ac.signal })) {
        frames.push(frame);
        if (frame.kind === "chunk" && frame.chunk.type === "data-compaction-status" && frame.chunk.data.phase === "started") {
          allowFinish?.();
        }
      }
    })();

    await subDone;
    await waitIdle(runtime, "c-late");

    const startedIndex = frames.findIndex(
      (f) => f.kind === "chunk" && f.chunk.type === "data-compaction-status" && f.chunk.data.phase === "started",
    );
    const checkpointMsgIndex = frames.findIndex(
      (f) => f.kind === "message" && f.message.id === "cp-live",
    );
    const completedIndex = frames.findIndex(
      (f) => f.kind === "chunk" && f.chunk.type === "data-compaction-status" && f.chunk.data.phase === "completed",
    );
    const assistantStartIndex = frames.findIndex(
      (f) => f.kind === "chunk" && f.chunk.type === "start" && f.chunk.messageId === "a1",
    );

    expect(startedIndex).toBeGreaterThanOrEqual(0);
    expect(checkpointMsgIndex).toBeGreaterThan(startedIndex);
    expect(completedIndex).toBeGreaterThan(checkpointMsgIndex);
    expect(assistantStartIndex).toBeGreaterThan(completedIndex);

    const ledger = await runtime.readLedger("c-late");
    const cpEntries = ledger.filter((entry) => entry.message.id === "cp-live");
    expect(cpEntries).toHaveLength(1);
    expect(ledger.map((entry) => entry.message.id === "cp-live" ? "cp-live" : entry.message.role)).toEqual([
      "user",
      "cp-live",
      "assistant",
    ]);
  });

  it("runtime.compact() 水合活跃与近期终态子代理（活跃优先、总量 <= 20），且普通轮 system prompt 不含动态子代理列表", async () => {
    const normalSystemPrompts: string[] = [];
    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        if (isSummaryPrompt(prompt)) {
          return { stream: textStream("summary keeps context", 80) };
        }
        const systemMsg = prompt.find((msg) => msg.role === "system");
        normalSystemPrompts.push(systemMsg?.content ?? "");
        return { stream: textStream("assistant ok", 80) };
      },
    });
    const persistence = memoryPersistence();
    const subagents = persistence.subagents;
    if (subagents === undefined) {
      throw new Error("Expected memoryPersistence() to provide subagents store.");
    }

    const parentId = "c-subagent-compact";
    const activeLinks = [
      { id: "act-1", name: "explorer", status: "running" as const, createdAt: 10 },
      { id: "act-2", name: "reviewer", status: "awaiting-human" as const, createdAt: 20 },
      { id: "act-3", name: "planner", status: "awaiting-parent" as const, createdAt: 30 },
    ];
    for (const item of activeLinks) {
      await subagents.create({
        childConversationId: item.id,
        parentConversationId: parentId,
        rootConversationId: parentId,
        parentCallId: `call-${item.id}`,
        agentName: item.name,
        depth: 1,
        status: item.status,
        createdAt: item.createdAt,
      });
    }
    for (let i = 1; i <= 22; i += 1) {
      await subagents.create({
        childConversationId: `done-${String(i)}`,
        parentConversationId: parentId,
        rootConversationId: parentId,
        parentCallId: `call-done-${String(i)}`,
        agentName: "worker",
        depth: 1,
        status: i % 3 === 0 ? "failed" : i % 2 === 0 ? "aborted" : "completed",
        createdAt: 100 + i,
        settledAt: 1000 + i,
      });
    }

    const runtime = createAgentRuntime({
      agent: {
        model,
        instructions: "You are a concise assistant.",
        subagents: [
          { name: "explorer", description: "Reads files" },
          { name: "reviewer", description: "Reviews code" },
          { name: "planner", description: "Plans work" },
          { name: "worker", description: "Runs tasks" },
        ],
      } satisfies AgentDefinition,
      persistence,
      prepareTurn: () => ({ compaction: { contextWindow: 100_000, mode: "manual" } }),
    });

    await runtime.enqueue(parentId, { text: "first turn" });
    await waitIdle(runtime, parentId);

    // 动态子代理列表变化前后再跑一轮，确认普通轮 system prompt 零前缀缓存破坏
    await subagents.create({
      childConversationId: "done-23",
      parentConversationId: parentId,
      rootConversationId: parentId,
      parentCallId: "call-done-23",
      agentName: "worker",
      depth: 1,
      status: "completed",
      createdAt: 123,
      settledAt: 1023,
    });
    await runtime.enqueue(parentId, { text: "second turn" });
    await waitIdle(runtime, parentId);

    expect(normalSystemPrompts).toHaveLength(2);
    expect(normalSystemPrompts[0]).toBe(normalSystemPrompts[1]);
    expect(normalSystemPrompts[0]).not.toContain("[Active subagents]");
    expect(normalSystemPrompts[0]).not.toContain("act-1");
    expect(normalSystemPrompts[0]).not.toContain("done-23");

    const outcome = await runtime.compact(parentId);
    expect(outcome.status).toBe("compacted");
    if (outcome.status !== "compacted" || outcome.entry === undefined) {
      throw new Error("Expected compaction checkpoint entry.");
    }
    const checkpointText = outcome.entry.parts
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n");

    expect(checkpointText).toContain("[Active subagents]");
    expect(checkpointText).toContain("- act-1 (explorer): running");
    expect(checkpointText).toContain("- act-2 (reviewer): awaiting-human");
    expect(checkpointText).toContain("- act-3 (planner): awaiting-parent");

    const listedLines = checkpointText.split("\n").filter((line) => line.startsWith("- "));
    expect(listedLines).toHaveLength(20);
    // 3 个活跃 + 最新 17 个终态（done-23 .. done-7）；更早的 done-1 .. done-6 应被截断排除
    expect(checkpointText).toContain("- done-23 (worker): completed");
    expect(checkpointText).toContain("- done-7 (worker): completed");
    for (let i = 1; i <= 6; i += 1) {
      expect(checkpointText).not.toContain(`- done-${String(i)} (`);
    }

    // 压缩后再跑一轮普通轮，system prompt 仍保持原样
    await runtime.enqueue(parentId, { text: "third turn" });
    await waitIdle(runtime, parentId);
    expect(normalSystemPrompts[2]).toBe(normalSystemPrompts[0]);
    expect(normalSystemPrompts[2]).not.toContain("[Active subagents]");
  });
});
