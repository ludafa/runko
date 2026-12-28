import { APICallError, simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  COMPACTION_FRAMING_PREFIX,
  executeCompaction,
  isContextOverflowError,
  runDefaultCompactionStrategy,
} from "../../src/compaction/summarize.js";
import type { RunkoUIMessage } from "../../src/state.js";
import { defineTool } from "../../src/tool.js";

const usage = {
  inputTokens: { total: 100, noCache: 80, cacheRead: 20, cacheWrite: undefined },
  outputTokens: { total: 20, text: 20, reasoning: undefined },
} as const;

function textStream(text: string) {
  return simulateReadableStream({
    chunks: [
      { type: "stream-start" as const, warnings: [] },
      { type: "text-start" as const, id: "t1" },
      { type: "text-delta" as const, id: "t1", delta: text },
      { type: "text-end" as const, id: "t1" },
      { type: "finish" as const, finishReason: { unified: "stop" as const, raw: undefined }, usage },
    ],
    initialDelayInMs: null,
    chunkDelayInMs: null,
  });
}

function reasoningOnlyStream() {
  return simulateReadableStream({
    chunks: [
      { type: "stream-start" as const, warnings: [] },
      { type: "reasoning-start" as const, id: "r1" },
      { type: "reasoning-delta" as const, id: "r1", delta: "thinking without final text" },
      { type: "reasoning-end" as const, id: "r1" },
      { type: "finish" as const, finishReason: { unified: "stop" as const, raw: undefined }, usage },
    ],
    initialDelayInMs: null,
    chunkDelayInMs: null,
  });
}

function userMsg(id: string, text: string): RunkoUIMessage {
  return { id, role: "user", parts: [{ type: "text", text }] };
}

describe("summarize & Fork 策略", () => {
  it("isContextOverflowError 识别 413 与典型上下文超限文案", () => {
    expect(
      isContextOverflowError(
        new APICallError({
          message: "too large",
          url: "https://example.com",
          requestBodyValues: {},
          statusCode: 413,
        }),
      ),
    ).toBe(true);
    expect(isContextOverflowError(new Error("prompt is too long: 210000 tokens"))).toBe(true);
    expect(isContextOverflowError(new Error("network timeout"))).toBe(false);
  });

  it("Fork 调用保留原 tools 并设置 toolChoice='none'；遇 PTL 裁旧重试并成功（验收 #6）", async () => {
    let attempts = 0;
    const seenToolCounts: number[] = [];
    const seenToolChoices: unknown[] = [];

    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        attempts += 1;
        seenToolCounts.push(options.tools?.length ?? 0);
        seenToolChoices.push(options.toolChoice);
        if (attempts === 1) {
          throw new APICallError({
            message: "context_length_exceeded",
            url: "https://example.com",
            requestBodyValues: {},
            statusCode: 400,
          });
        }
        return { stream: textStream("1. Primary Request: keep working") };
      },
    });

    const echo = defineTool({
      description: "echo",
      inputSchema: z.object({ text: z.string() }),
      execute: () => "ok",
    });

    const out = await runDefaultCompactionStrategy({
      model,
      system: "system prompt",
      messages: [userMsg("u1", "first"), userMsg("u2", "second"), userMsg("u3", "third")],
      tools: { echo },
      trigger: "auto",
      instructions: "retain migration paths",
    });

    expect(out.summary).toContain("Primary Request");
    expect(attempts).toBe(2);
    expect(seenToolCounts).toEqual([1, 1]);
    expect(seenToolChoices).toEqual([{ type: "none" }, { type: "none" }]);
  });

  it("网关不支持 toolChoice='none' 时自动降级去掉 tools 重试一次", async () => {
    let attempts = 0;
    const seenToolCounts: number[] = [];
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        attempts += 1;
        seenToolCounts.push(options.tools?.length ?? 0);
        if (attempts === 1) {
          throw new APICallError({
            message: "tool_choice none is unsupported",
            url: "https://example.com",
            requestBodyValues: {},
            statusCode: 400,
          });
        }
        return { stream: textStream("fallback summary") };
      },
    });

    const echo = defineTool({
      description: "echo",
      inputSchema: z.object({ text: z.string() }),
      execute: () => "ok",
    });

    const out = await runDefaultCompactionStrategy({
      model,
      system: undefined,
      messages: [userMsg("u1", "first")],
      tools: { echo },
      trigger: "manual",
    });

    expect(out.summary).toBe("fallback summary");
    expect(seenToolCounts).toEqual([1, 0]);
  });

  it("带 tools + toolChoice='none' 首次返回空文本（仅 reasoning）时去掉 tools 重试一次并成功", async () => {
    let attempts = 0;
    const seenToolCounts: number[] = [];
    const seenToolChoices: unknown[] = [];

    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        attempts += 1;
        seenToolCounts.push(options.tools?.length ?? 0);
        seenToolChoices.push(options.toolChoice);
        if (attempts === 1) {
          return { stream: reasoningOnlyStream() };
        }
        return { stream: textStream("  retry summary without tools  ") };
      },
    });

    const echo = defineTool({
      description: "echo",
      inputSchema: z.object({ text: z.string() }),
      execute: () => "ok",
    });

    const out = await runDefaultCompactionStrategy({
      model,
      system: "system prompt",
      messages: [userMsg("u1", "first")],
      tools: { echo },
      trigger: "manual",
    });

    expect(out.summary).toBe("retry summary without tools");
    expect(attempts).toBe(2);
    expect(seenToolCounts).toEqual([1, 0]);
    // AI SDK 在未传 toolChoice 时向模型层归一化为 { type: "auto" }。
    expect(seenToolChoices).toEqual([{ type: "none" }, { type: "auto" }]);
  });

  it("首次带 tools 与第二次无 tools 重试均返回空文本时抛出错误且只调两次模型", async () => {
    let attempts = 0;
    const seenToolCounts: number[] = [];
    const seenToolChoices: unknown[] = [];

    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        attempts += 1;
        seenToolCounts.push(options.tools?.length ?? 0);
        seenToolChoices.push(options.toolChoice);
        return { stream: reasoningOnlyStream() };
      },
    });

    const echo = defineTool({
      description: "echo",
      inputSchema: z.object({ text: z.string() }),
      execute: () => "ok",
    });

    await expect(
      runDefaultCompactionStrategy({
        model,
        system: "system prompt",
        messages: [userMsg("u1", "first")],
        tools: { echo },
        trigger: "auto",
      }),
    ).rejects.toThrow("Compaction summary model returned empty text.");

    expect(attempts).toBe(2);
    expect(seenToolCounts).toEqual([1, 0]);
    expect(seenToolChoices).toEqual([{ type: "none" }, { type: "auto" }]);
  });

  it("executeCompaction 生成带框定导语与 compaction metadata（无 turn/status）的检查点", async () => {
    const model = new MockLanguageModelV4({
      doStream: async () => ({ stream: textStream("structured summary body") }),
    });
    const messages = [userMsg("u1", "hello"), userMsg("u2", "world")];
    const result = await executeCompaction({
      activeMessages: messages,
      allMessages: messages,
      model,
      system: undefined,
      tools: {},
      trigger: "manual",
      instructions: "重点保留 u1",
    });

    expect(result.compacted).toBe(true);
    expect(result.entry?.role).toBe("user");
    expect(result.entry?.metadata?.turn).toBeUndefined();
    expect(result.entry?.metadata?.status).toBeUndefined();
    expect(result.entry?.metadata?.compaction?.trigger).toBe("manual");
    expect(result.entry?.metadata?.compaction?.instructions).toBe("重点保留 u1");
    const firstPart = result.entry?.parts[0];
    expect(firstPart?.type).toBe("text");
    if (firstPart?.type === "text") {
      expect(firstPart.text).toContain(COMPACTION_FRAMING_PREFIX);
      expect(firstPart.text).toContain("structured summary body");
    }
  });
});
