import { APICallError, simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineAgent } from "../../src/agent.js";
import type { CompactionEvent } from "../../src/compaction/types.js";
import { createSession, createSessionReadState } from "../../src/session.js";
import { createDerivedDataCollector } from "../../src/runtime.js";
import { RunkoResumeError } from "../../src/suspend.js";
import { defineTool } from "../../src/tool.js";
import type { RunkoChunk, RunkoUIMessage } from "../../src/state.js";
import type { RunkoFS } from "../../src/types.js";

function usageWith(inputTokens: number, outputTokens = 10) {
  return {
    inputTokens: { total: inputTokens, noCache: inputTokens, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: outputTokens, text: outputTokens, reasoning: undefined },
  } as const;
}

function stopStream(text: string, inputTokens = 30_000) {
  return simulateReadableStream({
    chunks: [
      { type: "stream-start" as const, warnings: [] },
      { type: "text-start" as const, id: "t1" },
      { type: "text-delta" as const, id: "t1", delta: text },
      { type: "text-end" as const, id: "t1" },
      { type: "finish" as const, finishReason: { unified: "stop" as const, raw: undefined }, usage: usageWith(inputTokens) },
    ],
    initialDelayInMs: null,
    chunkDelayInMs: null,
  });
}

function toolCallStream(toolCallId: string, toolName: string, input: Record<string, unknown>, inputTokens = 30_000) {
  return simulateReadableStream({
    chunks: [
      { type: "stream-start" as const, warnings: [] },
      { type: "tool-call" as const, toolCallId, toolName, input: JSON.stringify(input) },
      { type: "finish" as const, finishReason: { unified: "tool-calls" as const, raw: undefined }, usage: usageWith(inputTokens) },
    ],
    initialDelayInMs: null,
    chunkDelayInMs: null,
  });
}

function isSummaryCall(prompt: readonly { role: string; content: unknown }[]): boolean {
  const last = prompt[prompt.length - 1];
  if (last?.role !== "user") {
    return false;
  }
  const content = last.content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .map((part) => (typeof part === "object" && part !== null && "text" in part ? String(part.text) : ""))
            .join("\n")
        : "";
  return text.includes("Summarize the earlier conversation");
}

function memoryFs(initial: Record<string, string> = {}): RunkoFS & { files: Map<string, { content: string; mtime: number }> } {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const files = new Map<string, { content: string; mtime: number }>();
  for (const [k, v] of Object.entries(initial)) {
    files.set(k, { content: v, mtime: 100 });
  }
  return {
    files,
    readFile: async (path) => {
      const f = files.get(path);
      if (f === undefined) {
        throw new Error(`Not found: ${path}`);
      }
      return encoder.encode(f.content);
    },
    writeFile: async (path, data) => {
      const text = typeof data === "string" ? data : decoder.decode(data);
      const prev = files.get(path);
      files.set(path, { content: text, mtime: (prev?.mtime ?? 100) + 1 });
    },
    rm: async (path) => {
      files.delete(path);
    },
    mkdir: async () => {},
    readdir: async () => [],
    stat: async (path) => {
      const f = files.get(path);
      if (f === undefined) {
        throw new Error(`Not found: ${path}`);
      }
      return { type: "file", mtime: f.mtime, mimeType: "text/plain" };
    },
    glob: async () => [...files.keys()],
  };
}

async function drain(gen: AsyncGenerator<RunkoChunk>) {
  const chunks: RunkoChunk[] = [];
  for await (const chunk of gen) {
    chunks.push(chunk);
  }
  return chunks;
}

describe("core compaction 集成测试", () => {
  it("多步 turn 的 lastStepInputTokens 记录最后一步单步值（非累加）（验收 #4）", async () => {
    let step = 0;
    const stepTool = defineTool({
      description: "noop",
      inputSchema: z.object({}),
      execute: () => "ok",
    });
    const model = new MockLanguageModelV4({
      doStream: async () => {
        step += 1;
        if (step <= 4) {
          return { stream: toolCallStream(`c${step}`, "step-tool", {}, 30_000) };
        }
        return { stream: stopStream("all done", 30_000) };
      },
    });

    const session = createSession(
      defineAgent({ model, tools: { "step-tool": stepTool } }),
      { fs: memoryFs() },
    );
    await session.send("run 5 steps");
    const last = session.toJSON().messages.at(-1);
    expect(last?.metadata?.usage?.inputTokens).toBe(150_000);
    expect(last?.metadata?.lastStepInputTokens).toBe(30_000);
  });

  it("未达阈值时遇 413 触发 Reactive 溢出兜底并回滚半成品重试成功（验收 #7）", async () => {
    let mainCalls = 0;
    let summaryCalls = 0;
    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        if (isSummaryCall(prompt)) {
          summaryCalls += 1;
          return { stream: stopStream("reactive summary", 100) };
        }
        mainCalls += 1;
        if (mainCalls === 1) {
          throw new APICallError({
            message: "prompt is too long",
            url: "https://example.com",
            requestBodyValues: {},
            statusCode: 413,
          });
        }
        return { stream: stopStream("recovered after overflow", 100) };
      },
    });

    const session = createSession(
      defineAgent({
        model,
        compaction: {
          contextWindow: 200_000,
          triggerTokens: 150_000,
          reactiveOnOverflow: true,
        },
      }),
      { fs: memoryFs() },
    );

    const chunks = await drain(session.stream("hello overflow"));
    expect(mainCalls).toBe(2);
    expect(summaryCalls).toBe(1);
    expect(chunks.some((c) => c.type === "data-compaction-status" && c.data.phase === "completed" && c.data.trigger === "overflow")).toBe(true);
    const messages = session.toJSON().messages;
    expect(messages.some((m) => m.metadata?.compaction?.trigger === "overflow")).toBe(true);
    expect(messages.at(-1)?.metadata?.status).toBe("completed");
  });

  it("连续失败 3 次触发压缩熔断，不再调用摘要模型（验收 #8①）", async () => {
    let summaryCalls = 0;
    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        if (isSummaryCall(prompt)) {
          summaryCalls += 1;
          throw new Error("summary service down");
        }
        return { stream: stopStream("main reply " + "x".repeat(400), 1000) };
      },
    });

    const events: CompactionEvent[] = [];
    const session = createSession(
      defineAgent({
        model,
        compaction: {
          contextWindow: 2_000,
          triggerTokens: 10,
          keepRecentTokens: 0,
          maxConsecutiveFailures: 3,
          reactiveOnOverflow: false,
        },
      }),
      {
        fs: memoryFs(),
        onCompactionEvent: (event) => events.push(event),
      },
    );

    await session.send("t1");
    await session.send("t2");
    await session.send("t3");
    await session.send("t4");

    expect(summaryCalls).toBe(3);
    expect(events.some((e) => e.phase === "failed" && e.circuitBreakerTripped === true)).toBe(true);
    expect(session.toJSON().messages.some((m) => m.metadata?.compaction !== undefined)).toBe(false);
  });

  it("不收敛后触发防抖，增量未达标前不再重复自动压缩（验收 #8②）", async () => {
    let summaryCalls = 0;
    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        if (isSummaryCall(prompt)) {
          summaryCalls += 1;
          return { stream: stopStream("long summary ".repeat(40), 200) };
        }
        return { stream: stopStream("ok", 200) };
      },
    });

    const session = createSession(
      defineAgent({
        model,
        compaction: {
          contextWindow: 1000,
          triggerTokens: 5,
          keepRecentTokens: 0,
          reactiveOnOverflow: false,
        },
      }),
      { fs: memoryFs() },
    );

    await session.send("first");
    await session.send("second");
    expect(summaryCalls).toBe(1);
  });

  it("悬空调用态与 handed-over 态严禁压缩，中止时零污染（验收 #9）", async () => {
    const suspendTool = defineTool({
      description: "wait",
      inputSchema: z.object({}),
      execute: (_input, ctx) => ctx.suspend("waiting"),
    });
    const model = new MockLanguageModelV4({
      doStream: async () => ({ stream: toolCallStream("pend-1", "suspend-tool", {}, 10) }),
    });

    const session = createSession(
      defineAgent({
        model,
        tools: { "suspend-tool": suspendTool },
        compaction: { contextWindow: 10_000, mode: "manual" },
      }),
      { fs: memoryFs() },
    );

    await drain(session.stream("pause here"));
    await expect(session.compact()).rejects.toThrow(RunkoResumeError);

    const handedOverState = {
      id: "ho-1",
      turn: 1,
      createdAt: 1,
      messages: [
        { id: "u1", role: "user" as const, parts: [{ type: "text" as const, text: "hi" }] },
        {
          id: "a1",
          role: "assistant" as const,
          parts: [{ type: "step-start" as const }],
          metadata: { turn: 1, status: "handed-over" as const, handedOver: { callIds: [] } },
        },
      ],
    };
    const hoSession = createSession(
      defineAgent({ model, compaction: { contextWindow: 10_000, mode: "manual" } }),
      { fs: memoryFs(), resume: handedOverState },
    );
    await expect(hoSession.compact()).rejects.toThrow(/handed over/);

    const abortController = new AbortController();
    const abortModel = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        if (isSummaryCall(prompt)) {
          abortController.abort(new Error("user stopped"));
          throw new Error("aborted");
        }
        return { stream: stopStream("normal reply", 10) };
      },
    });
    const abortSession = createSession(
      defineAgent({ model: abortModel, compaction: { contextWindow: 10_000, mode: "manual" } }),
      { fs: memoryFs() },
    );
    await abortSession.send("normal");
    const countBefore = abortSession.toJSON().messages.length;
    await expect(abortSession.compact({ signal: abortController.signal })).rejects.toThrow();
    expect(abortSession.toJSON().messages).toHaveLength(countBefore);
  });

  it("content 水合模式压缩后直接 edit-file 成功且不被 read-before-write 拒单（验收 #10）", async () => {
    const fs = memoryFs({ "/src/a.ts": "export const x = 1;\n" });
    const readState = createSessionReadState();
    const derivedData = createDerivedDataCollector();
    const editFile = defineTool({
      description: "edit file",
      inputSchema: z.object({ path: z.string(), next: z.string() }),
      execute: async (input) => {
        const stat = await fs.stat(input.path);
        const lastRead = readState.get(input.path);
        if (lastRead === undefined || lastRead !== stat.mtime) {
          return { isError: true, content: "must read-file first" };
        }
        await fs.writeFile(input.path, input.next);
        const updated = await fs.stat(input.path);
        if (updated.mtime !== undefined) {
          readState.set(input.path, updated.mtime);
        }
        return "edited";
      },
    });

    const seedState = {
      id: "rehydrate-1",
      turn: 1,
      createdAt: 1,
      messages: [
        { id: "u1", role: "user" as const, parts: [{ type: "text" as const, text: "read /src/a.ts" }] },
        {
          id: "a1",
          role: "assistant" as const,
          parts: [
            {
              type: "tool-read-file" as const,
              toolCallId: "rf1",
              state: "output-available" as const,
              input: { path: "/src/a.ts" },
              output: "export const x = 1;\n",
            },
            {
              type: "data-plan-update" as const,
              id: "plan-update",
              data: { items: [{ text: "edit /src/a.ts", completed: false }] },
            },
          ],
          metadata: { turn: 1, status: "completed" as const },
        },
      ] satisfies RunkoUIMessage[],
    };

    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        if (isSummaryCall(prompt)) {
          return { stream: stopStream("summary of read", 50) };
        }
        const last = prompt.at(-1);
        if (last?.role === "tool") {
          return { stream: stopStream("edit succeeded", 50) };
        }
        return {
          stream: toolCallStream("ef1", "edit-file", { path: "/src/a.ts", next: "export const x = 2;\n" }, 50),
        };
      },
    });

    const session = createSession(
      defineAgent({
        model,
        tools: { "edit-file": editFile },
        compaction: {
          contextWindow: 100_000,
          mode: "manual",
          keepRecentTokens: 0,
          rehydrate: { recentFiles: "content", plan: true, skills: true },
        },
      }),
      { fs, readState, derivedData, resume: seedState },
    );

    expect(readState.get("/src/a.ts")).toBeUndefined();
    const compactResult = await session.compact();
    expect(compactResult.compacted).toBe(true);
    expect(readState.get("/src/a.ts")).toBe(100);
    const cpText = compactResult.entry?.parts[0];
    if (cpText?.type === "text") {
      expect(cpText.text).toContain("[Active Plan]");
      expect(cpText.text).toContain("export const x = 1;");
    }

    const turnResult = await session.send("now edit /src/a.ts");
    expect(turnResult.finalResponse).toBe("edit succeeded");
    const updated = await fs.readFile("/src/a.ts");
    expect(new TextDecoder().decode(updated)).toBe("export const x = 2;\n");
  });
});
