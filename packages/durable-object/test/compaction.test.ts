/**
 * Durable Object（真实 workerd + 对象 SQLite）零改表上下文压缩测试。
 */
import type { DrivenSession, SessionFactory } from "@runko/agent";
import type { CompactionResult, RunkoUIMessage } from "@runko/core";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { createDurableObjectRuntime } from "../src/index.js";
import { freshObject } from "./helpers/cases.js";
import { createFakeSessionFactory, runOneTurn } from "./helpers/fake-session.js";

function createCompactableFakeSessionFactory() {
  const base = createFakeSessionFactory();
  const compactCalls: { instructions?: string }[] = [];

  const factory: SessionFactory = async (agent, options) => {
    const session = await base.factory(agent, options);
    const wrapped: DrivenSession = {
      stream: (input, opts) => session.stream(input, opts),
      toJSON: () => session.toJSON(),
      compact: (opts): Promise<CompactionResult> => {
        compactCalls.push(opts?.instructions !== undefined ? { instructions: opts.instructions } : {});
        const state = session.toJSON();
        const upToMessageId = state.messages.at(-1)?.id ?? "unknown";
        const entry: RunkoUIMessage = {
          id: `cp-${crypto.randomUUID()}`,
          role: "user",
          parts: [{ type: "text", text: "do summary checkpoint" }],
          metadata: {
            compaction: {
              upToMessageId,
              trigger: "manual",
              ...(opts?.instructions !== undefined ? { instructions: opts.instructions } : {}),
              summarizedMessageCount: state.messages.length,
              tokensBefore: 1200,
              tokensAfter: 180,
              durationMs: 12,
            },
          },
        };
        return Promise.resolve({
          compacted: true,
          entry,
          tokensBefore: 1200,
          tokensAfter: 180,
          summarizedMessageCount: state.messages.length,
          durationMs: 12,
        });
      },
    };
    return wrapped;
  };

  return {
    factory,
    next: () => base.next(),
    compactCalls,
  };
}

describe("Durable Object compaction（零改表）", () => {
  it("支持 runtime.compact() 与 continueWith，对象 SQLite 原样持久并可回放", async () => {
    await runInDurableObject(freshObject("compaction"), async (_instance, state) => {
      const sessions = createCompactableFakeSessionFactory();
      const { runtime, ready } = createDurableObjectRuntime(state, {
        agent: { model: "test/m", compaction: { contextWindow: 100_000, mode: "manual" } },
        prepareTurn: () => ({}),
        sessionFactory: sessions.factory,
        watchdogInterval: 0,
      });
      await ready;

      expect((await runtime.enqueue("c-do", { text: "first round" })).mode).toBe("started");
      const first = await sessions.next();
      await runOneTurn(first, "first reply", 1);
      await vi.waitFor(async () => {
        expect((await runtime.getActivity("c-do")).active).toBe(false);
      });

      const outcome = await runtime.compact("c-do", {
        instructions: "keep details",
        continueWith: { text: "second round" },
      });
      expect(outcome.status).toBe("compacted");
      if (outcome.status === "compacted") {
        expect(outcome.continued).toEqual({ mode: "started" });
      }
      expect(sessions.compactCalls).toEqual([{ instructions: "keep details" }]);

      // compact 创建的 session 与 continueWith 创建的 session 各领一个
      const _compactSession = await sessions.next();
      const followUpSession = await sessions.next();
      void _compactSession;
      await runOneTurn(followUpSession, "second reply", 2);
      await vi.waitFor(async () => {
        expect((await runtime.getActivity("c-do")).active).toBe(false);
      });

      const ledger: RunkoUIMessage[] = (await runtime.readLedger("c-do")).map((row) => row.message);
      expect(ledger).toHaveLength(5);
      expect(ledger[2]?.metadata?.compaction?.trigger).toBe("manual");
      expect(ledger[2]?.metadata?.compaction?.instructions).toBe("keep details");
      expect(ledger[4]?.metadata?.turn).toBe(2);
      expect(state.storage.sql.exec("SELECT count(*) AS n FROM agent_ledger").one()).toEqual({ n: 5 });
    });
  });
});
