import { convertToModelMessages } from "ai";
import { describe, expect, it } from "vitest";
import { deriveActiveMessages, normalizeModelMessages } from "../../src/compaction/projection.js";
import type { RunkoUIMessage } from "../../src/state.js";
import { validateSessionMessages } from "../../src/state.js";

function userMsg(id: string, text: string): RunkoUIMessage {
  return { id, role: "user", parts: [{ type: "text", text }] };
}

function assistantMsg(id: string, text: string): RunkoUIMessage {
  return { id, role: "assistant", parts: [{ type: "text", text }] };
}

function checkpointMsg(id: string, upToMessageId: string, summary = "summary"): RunkoUIMessage {
  return {
    id,
    role: "user",
    parts: [{ type: "text", text: summary }],
    metadata: {
      compaction: {
        upToMessageId,
        trigger: "auto",
        summarizedMessageCount: 2,
        tokensBefore: 1000,
        tokensAfter: 200,
        durationMs: 50,
      },
    },
  };
}

describe("deriveActiveMessages", () => {
  it("没有检查点时返回全量消息副本且不共享数组引用", () => {
    const ledger = [userMsg("u1", "hi"), assistantMsg("a1", "hello")];
    const active = deriveActiveMessages(ledger);
    expect(active).toEqual(ledger);
    expect(active).not.toBe(ledger);
  });

  it("按 upToMessageId 过滤切点（含）之前历史，摘要置首并保留尾巴与后续消息（验收 #1）", () => {
    const u1 = userMsg("u1", "old 1");
    const a1 = assistantMsg("a1", "old 2");
    const u2 = userMsg("u2", "tail 1");
    const a2 = assistantMsg("a2", "tail 2");
    const cp = checkpointMsg("cp1", "a1", "sum-1");
    const u3 = userMsg("u3", "after 1");
    const ledger = [u1, a1, u2, a2, cp, u3];

    expect(deriveActiveMessages(ledger)).toEqual([cp, u2, a2, u3]);
  });

  it("链式压缩只认最新检查点，旧检查点不进模型上下文但原样留在账本（验收 #2）", () => {
    const u1 = userMsg("u1", "r1");
    const a1 = assistantMsg("a1", "r1a");
    const cp1 = checkpointMsg("cp1", "a1", "sum-1");
    const u2 = userMsg("u2", "r2");
    const a2 = assistantMsg("a2", "r2a");
    const u3 = userMsg("u3", "r3");
    const cp2 = checkpointMsg("cp2", "a2", "sum-2");
    const u4 = userMsg("u4", "r4");
    const ledger = [u1, a1, cp1, u2, a2, u3, cp2, u4];

    const active = deriveActiveMessages(ledger);
    expect(active).toEqual([cp2, u3, u4]);
    expect(ledger).toContain(cp1);
    expect(ledger).toContain(cp2);
  });

  it("切点找不到时退回最新检查点之后的消息", () => {
    const cp = checkpointMsg("cp1", "missing-id", "sum-1");
    const u2 = userMsg("u2", "after");
    expect(deriveActiveMessages([userMsg("u1", "before"), cp, u2])).toEqual([cp, u2]);
  });

  it("compaction 检查点可通过 validateSessionMessages 深层校验", async () => {
    const ledger = [userMsg("u1", "hi"), checkpointMsg("cp1", "u1", "sum")];
    const validated = await validateSessionMessages(ledger);
    expect(validated).toHaveLength(2);
    expect(validated[1]?.metadata?.compaction?.upToMessageId).toBe("u1");
  });
});

describe("normalizeModelMessages", () => {
  it("合并相邻 user 消息且保留工具配对与图片部件，不改动原数组（验收 #3）", async () => {
    const cp = checkpointMsg("cp1", "u1", "summary text");
    const nextUser: RunkoUIMessage = {
      id: "u2",
      role: "user",
      parts: [
        { type: "text", text: "follow-up" },
        { type: "file", mediaType: "image/png", url: "data:image/png;base64,aGk=" },
      ],
    };
    const modelMessages = await convertToModelMessages([cp, nextUser]);
    const snapshot = JSON.stringify(modelMessages);
    const normalized = normalizeModelMessages(modelMessages);

    expect(normalized).toHaveLength(1);
    expect(normalized[0]?.role).toBe("user");
    expect(Array.isArray(normalized[0]?.content)).toBe(true);
    if (normalized[0]?.role === "user" && Array.isArray(normalized[0].content)) {
      expect(normalized[0].content).toHaveLength(3);
      expect(normalized[0].content[0]).toEqual({ type: "text", text: "summary text" });
      expect(normalized[0].content[1]).toEqual({ type: "text", text: "follow-up" });
      expect(normalized[0].content[2]?.type).toBe("file");
    }
    expect(JSON.stringify(modelMessages)).toBe(snapshot);
  });

  it("不合并被 assistant/tool 隔开的 user 消息", () => {
    const input = [
      { role: "user" as const, content: "a" },
      { role: "assistant" as const, content: [{ type: "text" as const, text: "b" }] },
      { role: "user" as const, content: "c" },
    ];
    const normalized = normalizeModelMessages(input);
    expect(normalized).toHaveLength(3);
  });
});
