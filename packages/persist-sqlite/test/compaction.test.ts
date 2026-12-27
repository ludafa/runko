import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { migrate, sqlitePersistence } from "../src/index.js";

type LedgerMessage = Parameters<ReturnType<typeof sqlitePersistence>["ledger"]["append"]>[0]["message"];

describe("persist-sqlite compaction 零改表兼容性", () => {
  it("无损存取含 metadata.compaction 与 lastStepInputTokens 的 RunkoUIMessage", async () => {
    const db = new Database(":memory:");
    await migrate(db);
    const persistence = sqlitePersistence(db);

    const checkpoint: LedgerMessage = {
      id: "cp-1",
      role: "user",
      parts: [{ type: "text", text: "summary body" }],
      metadata: {
        compaction: {
          upToMessageId: "a-1",
          trigger: "auto",
          instructions: "keep paths",
          summarizedMessageCount: 4,
          tokensBefore: 120_000,
          tokensAfter: 18_000,
          durationMs: 420,
          providerState: { opaque: "token-1" },
        },
      },
    };
    const reply: LedgerMessage = {
      id: "a-2",
      role: "assistant",
      parts: [{ type: "text", text: "ok" }],
      metadata: {
        turn: 2,
        status: "completed",
        usage: { inputTokens: 90_000, outputTokens: 100 },
        lastStepInputTokens: 30_000,
      },
    };

    expect((await persistence.ledger.append({ conversationId: "c1", seq: 1, message: checkpoint, ts: 1000 })).ok).toBe(true);
    expect((await persistence.ledger.append({ conversationId: "c1", seq: 2, message: reply, ts: 1001 })).ok).toBe(true);

    const rows = await persistence.ledger.read("c1");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.message).toEqual(checkpoint);
    expect(rows[1]?.message).toEqual(reply);
    db.close();
  });
});
