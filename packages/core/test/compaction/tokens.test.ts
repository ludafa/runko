import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  computeTriggerTokens,
  createWatermarkTracker,
  estimateMessagesTokens,
  estimateMessageTokens,
  estimateSystemAndToolsTokens,
  estimateTextTokens,
} from "../../src/compaction/tokens.js";
import type { RunkoUIMessage } from "../../src/state.js";
import { defineTool } from "../../src/tool.js";

describe("token 估算与触发阈值", () => {
  it("区分 ASCII 与非 ASCII/CJK 字符估算", () => {
    const ascii = "a".repeat(35);
    const cjk = "中".repeat(30);
    expect(estimateTextTokens("")).toBe(0);
    expect(estimateTextTokens(ascii)).toBe(10);
    expect(estimateTextTokens(cjk)).toBe(20);
  });

  it("图片部件按固定预算计数，跳过不进模型的 data-* 与 step-start", () => {
    const msg: RunkoUIMessage = {
      id: "m1",
      role: "assistant",
      parts: [
        { type: "step-start" },
        { type: "text", text: "ok" },
        { type: "file", mediaType: "image/png", url: "data:image/png;base64,AAAA" },
        {
          type: "data-tool-timing",
          id: "c1",
          data: { toolCallId: "c1", startedAt: 1, completedAt: 2 },
        },
      ],
    };
    const withoutData: RunkoUIMessage = {
      id: "m1",
      role: "assistant",
      parts: [
        { type: "text", text: "ok" },
        { type: "file", mediaType: "image/png", url: "data:image/png;base64,AAAA" },
      ],
    };
    expect(estimateMessageTokens(msg)).toBe(estimateMessageTokens(withoutData));
    expect(estimateMessageTokens(msg)).toBeGreaterThan(1500);
  });

  it("估算 system 与工具 schema 的不可缩减开销", () => {
    const t = defineTool({
      description: "Read a file from disk",
      inputSchema: z.object({ path: z.string(), offset: z.number().optional() }),
      execute: () => "ok",
    });
    const base = estimateSystemAndToolsTokens(undefined, {});
    const withAll = estimateSystemAndToolsTokens("You are helpful.", { "read-file": t });
    expect(base).toBe(0);
    expect(withAll).toBeGreaterThan(20);
  });

  it("computeTriggerTokens 按有效窗口、比例与安全缓冲取小，并严格低于 maxContextTokens", () => {
    expect(computeTriggerTokens(undefined, {})).toBeUndefined();
    const res = computeTriggerTokens({ contextWindow: 200_000 }, {});
    expect(res?.effectiveWindow).toBe(200_000 - 16_384);
    expect(res?.triggerTokens).toBe(Math.floor((200_000 - 16_384) * 0.8));

    const capped = computeTriggerTokens(
      { contextWindow: 100_000, triggerTokens: 90_000 },
      { maxContextTokens: 50_000 },
    );
    expect(capped?.triggerTokens).toBe(49_999);
  });

  it("ContextWatermarkTracker 使用单步真实 inputTokens 加未计量增量，reset 后重新估算", () => {
    const m1: RunkoUIMessage = { id: "u1", role: "user", parts: [{ type: "text", text: "hello" }] };
    const m2: RunkoUIMessage = {
      id: "a1",
      role: "assistant",
      parts: [{ type: "text", text: "big output ".repeat(50) }],
      metadata: { lastStepInputTokens: 30_000 },
    };
    const m3: RunkoUIMessage = { id: "u2", role: "user", parts: [{ type: "text", text: "next" }] };

    const tracker = createWatermarkTracker([m1, m2, m3], 500);
    const est = tracker.estimate([m1, m2, m3]);
    expect(est).toBe(30_000 + estimateMessagesTokens([m2, m3]));

    tracker.recordStep(12_000, 3);
    const m4: RunkoUIMessage = { id: "a2", role: "assistant", parts: [{ type: "text", text: "reply" }] };
    expect(tracker.estimate([m1, m2, m3, m4])).toBe(12_000 + estimateMessagesTokens([m4]));

    tracker.reset();
    expect(tracker.estimate([m1, m2, m3, m4])).toBe(500 + estimateMessagesTokens([m1, m2, m3, m4]));
  });

  it("lastStepInputTokens 异常偏小（低于前缀估算 25%）时回落到完整估算", () => {
    const hugeUser: RunkoUIMessage = {
      id: "u1",
      role: "user",
      parts: [{ type: "text", text: "payload ".repeat(4000) }],
    };
    const tinyMeasuredReply: RunkoUIMessage = {
      id: "a1",
      role: "assistant",
      parts: [{ type: "text", text: "ok" }],
      metadata: { lastStepInputTokens: 120 },
    };
    const tracker = createWatermarkTracker([hugeUser, tinyMeasuredReply], 500);
    expect(tracker.estimate([hugeUser, tinyMeasuredReply])).toBe(
      500 + estimateMessagesTokens([hugeUser, tinyMeasuredReply]),
    );
  });
});
