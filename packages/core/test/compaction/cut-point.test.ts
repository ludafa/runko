import { describe, expect, it } from "vitest";
import { selectCutPoint } from "../../src/compaction/cut-point.js";
import type { RunkoUIMessage } from "../../src/state.js";

function msg(id: string, text: string, role: "user" | "assistant" = "user"): RunkoUIMessage {
  return { id, role, parts: [{ type: "text", text }] };
}

describe("selectCutPoint", () => {
  it("没有非检查点消息时返回 undefined", () => {
    expect(selectCutPoint({ activeMessages: [], trigger: "manual" })).toBeUndefined();
    expect(
      selectCutPoint({
        activeMessages: [
          {
            id: "cp1",
            role: "user",
            parts: [{ type: "text", text: "summary" }],
            metadata: {
              compaction: {
                upToMessageId: "u0",
                trigger: "auto",
                summarizedMessageCount: 1,
                tokensBefore: 100,
                tokensAfter: 50,
                durationMs: 10,
              },
            },
          },
        ],
        trigger: "manual",
      }),
    ).toBeUndefined();
  });

  it("按 keepRecentTokens 倒序保留尾巴并始终保护本步新注入的 steer 消息", () => {
    const m1 = msg("u1", "a".repeat(350));
    const m2 = msg("a1", "b".repeat(350), "assistant");
    const m3 = msg("u2", "c".repeat(350));
    const steer = msg("s1", "steer instruction");

    const cut = selectCutPoint({
      activeMessages: [m1, m2, m3, steer],
      keepRecentTokens: 150,
      trigger: "auto",
      pinnedTailIds: new Set(["s1"]),
    });

    expect(cut).toBeDefined();
    expect(cut?.keptTail.map((m) => m.id)).toEqual(["u2", "s1"]);
    expect(cut?.upToMessageId).toBe("a1");
    expect(cut?.summarizedMessageCount).toBe(2);
  });

  it("overflow 模式下清空可选尾巴但保留 pinnedTailIds", () => {
    const m1 = msg("u1", "hello");
    const m2 = msg("a1", "world", "assistant");
    const steer = msg("s1", "keep me");

    const cut = selectCutPoint({
      activeMessages: [m1, m2, steer],
      keepRecentTokens: 16_000,
      trigger: "overflow",
      pinnedTailIds: new Set(["s1"]),
    });

    expect(cut?.toSummarize.map((m) => m.id)).toEqual(["u1", "a1"]);
    expect(cut?.keptTail.map((m) => m.id)).toEqual(["s1"]);
    expect(cut?.upToMessageId).toBe("a1");
  });

  it("manual 模式下即使短对话小于默认尾巴预算也会压缩非钉住消息", () => {
    const m1 = msg("u1", "short question");
    const m2 = msg("a1", "short answer", "assistant");
    const cut = selectCutPoint({
      activeMessages: [m1, m2],
      keepRecentTokens: 16_000,
      trigger: "manual",
    });

    expect(cut?.summarizedMessageCount).toBe(1);
    expect(cut?.upToMessageId).toBe("u1");
    expect(cut?.keptTail.map((m) => m.id)).toEqual(["a1"]);
  });

  it("auto 模式下大输出超过有效窗口 50% 上限时自动收缩尾巴，避免架空压缩", () => {
    const m1 = msg("u1", "old");
    const huge = msg("a1", "x".repeat(7000), "assistant");
    const cut = selectCutPoint({
      activeMessages: [m1, huge],
      keepRecentTokens: 16_000,
      effectiveWindow: 1000,
      overheadTokens: 100,
      trigger: "auto",
    });

    expect(cut?.toSummarize.map((m) => m.id)).toEqual(["u1", "a1"]);
    expect(cut?.keptTail).toEqual([]);
  });
});
