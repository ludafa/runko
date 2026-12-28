/**
 * `@runko/persist-sqlite` 完整档子代理端到端落库测试：
 * 用真实 better-sqlite3 文件库走通「spawn-agent → 挂起 → 关闭连接/换新 runtime2 实例恢复 →
 * listSubagents 校验 → data-subagent-ref 持久化与回放」。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRuntime, DrivenSession, SessionFactory, SubagentDispatcher } from "@runko/agent";
import { createAgentRuntime } from "@runko/agent";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";

import { migrate, sqliteArbitration, sqlitePersistence } from "../src/index.js";

type RuntimeOptions = Parameters<typeof createAgentRuntime>[0];
type SessionAgent = Parameters<SessionFactory>[0];
type SessionOpts = Parameters<SessionFactory>[1];
type LedgerMessage = Parameters<ReturnType<typeof sqlitePersistence>["ledger"]["append"]>[0]["message"];
type SubagentToolContext = Parameters<NonNullable<SessionAgent["tools"]>[string]["execute"]>[1];

class SuspendSentinel extends Error {
  readonly reason: string | undefined;
  constructor(reason?: string) {
    super(reason ?? "suspended");
    this.reason = reason;
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolveFn: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => {
    resolveFn = resolve;
  });
  return { promise, resolve: resolveFn };
}

function buildToolContext(callId: string, abortSignal: AbortSignal): SubagentToolContext {
  const unsupportedFs: SubagentToolContext["fs"] = {
    readFile: () => Promise.reject(new Error("unused in test")),
    writeFile: () => Promise.reject(new Error("unused in test")),
    rm: () => Promise.reject(new Error("unused in test")),
    mkdir: () => Promise.reject(new Error("unused in test")),
    readdir: () => Promise.reject(new Error("unused in test")),
    stat: () => Promise.reject(new Error("unused in test")),
    glob: () => Promise.reject(new Error("unused in test")),
  };
  return {
    fs: unsupportedFs,
    abortSignal,
    callId,
    session: { id: "parent-sqlite", turn: 1 },
    getSkill: () => ({ file: () => ({ text: () => Promise.reject(new Error("unused")) }) }),
    update: () => undefined,
    suspend: (reason?: string): never => {
      throw new SuspendSentinel(reason);
    },
  };
}

function foldById(rows: readonly { message: LedgerMessage }[]): LedgerMessage[] {
  const positions = new Map<string, number>();
  const folded: LedgerMessage[] = [];
  for (const row of rows) {
    const idx = positions.get(row.message.id);
    if (idx === undefined) {
      positions.set(row.message.id, folded.length);
      folded.push(row.message);
    } else {
      folded[idx] = row.message;
    }
  }
  return folded;
}

function extractSummary(output: unknown): string {
  if (typeof output === "object" && output !== null && !Array.isArray(output) && "summary" in output) {
    return typeof output.summary === "string" ? output.summary : "";
  }
  return "";
}

function createParentSessionFactory(spawnCallId: string, onResumed: (summary: string) => void): SessionFactory {
  return (agent: SessionAgent, options: SessionOpts): DrivenSession => {
    const resume = options.resume;
    const messages: LedgerMessage[] = resume === undefined ? [] : [...resume.messages];
    const id = resume?.id ?? "parent-sqlite";
    const createdAt = resume?.createdAt ?? Date.now();
    let turn = resume?.turn ?? 0;

    return {
      async *stream(input, opts) {
        turn += 1;
        messages.push({ id: `u-${String(turn)}`, role: "user", parts: [{ type: "text", text: input }] });
        const spawnTool = agent.tools?.["spawn-agent"];
        if (spawnTool === undefined) {
          throw new Error("Expected spawn-agent tool to be registered on runtime1.");
        }
        const abortSignal = opts?.signal ?? new AbortController().signal;
        try {
          const result = await spawnTool.execute(
            { agent: "worker", prompt: "compute sqlite result", mode: "sync" },
            buildToolContext(spawnCallId, abortSignal),
          );
          messages.push({
            id: `a-${String(turn)}`,
            role: "assistant",
            parts: [{ type: "text", text: `inline:${extractSummary(result)}` }],
            metadata: { turn, usage: {}, status: "completed" },
          });
          yield { type: "message-metadata", messageMetadata: { turn, usage: {}, status: "completed" } };
          return { finalResponse: "", usage: {} };
        } catch (error) {
          if (error instanceof SuspendSentinel) {
            const suspendedMsg: LedgerMessage = {
              id: `a-suspend-${String(turn)}`,
              role: "assistant",
              parts: [
                { type: "step-start" },
                {
                  type: "tool-spawn-agent",
                  toolCallId: spawnCallId,
                  state: "input-available",
                  input: { agent: "worker", prompt: "compute sqlite result", mode: "sync" },
                },
              ],
              metadata: {
                turn,
                usage: {},
                status: "suspended",
                suspended: { callIds: [spawnCallId], reason: error.reason },
              },
            };
            messages.push(suspendedMsg);
            yield {
              type: "message-metadata",
              messageMetadata: {
                turn,
                usage: {},
                status: "suspended",
                suspended: { callIds: [spawnCallId], reason: error.reason },
              },
            };
            return { finalResponse: "", usage: {} };
          }
          throw error;
        }
      },
      async *settleAndRun(callId, settlement) {
        turn += 1;
        const output = settlement.kind === "output" ? settlement.output : { error: "unexpected" };
        const summary = extractSummary(output);
        onResumed(summary);

        const lastIndex = messages.length - 1;
        const last = messages[lastIndex];
        if (last !== undefined) {
          const nextParts: LedgerMessage["parts"] = last.parts.map((part) => {
            if (part.type === "tool-spawn-agent" && part.toolCallId === callId) {
              return {
                type: "tool-spawn-agent",
                toolCallId: callId,
                state: "output-available",
                input: part.input,
                output,
              };
            }
            return part;
          });
          messages[lastIndex] = {
            ...last,
            parts: nextParts,
            metadata: {
              ...(last.metadata ?? {}),
              status: "completed",
            },
          };
        }
        messages.push({
          id: `a-final-${String(turn)}`,
          role: "assistant",
          parts: [{ type: "text", text: `parent final: ${summary}` }],
          metadata: {
            turn,
            usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
            status: "completed",
          },
        });
        yield { type: "message-metadata", messageMetadata: { turn, usage: {}, status: "completed" } };
        return { finalResponse: `parent final: ${summary}`, usage: {} };
      },
      toJSON() {
        return { id, turn, messages: [...messages], createdAt };
      },
    };
  };
}

function createChildSessionFactory(gate: Deferred<string>, started: Deferred<void>): SessionFactory {
  return (_agent: SessionAgent, options: SessionOpts): DrivenSession => {
    const resume = options.resume;
    const messages: LedgerMessage[] = resume === undefined ? [] : [...resume.messages];
    const id = resume?.id ?? "child-sqlite";
    const createdAt = resume?.createdAt ?? Date.now();
    let turn = resume?.turn ?? 0;

    return {
      async *stream(input) {
        turn += 1;
        messages.push({ id: `cu-${String(turn)}`, role: "user", parts: [{ type: "text", text: input }] });
        started.resolve();
        const text = await gate.promise;
        messages.push({
          id: `ca-${String(turn)}`,
          role: "assistant",
          parts: [{ type: "text", text }],
          metadata: {
            turn,
            usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
            status: "completed",
          },
        });
        yield { type: "message-metadata", messageMetadata: { turn, usage: {}, status: "completed" } };
        return { finalResponse: text, usage: {} };
      },
      toJSON() {
        return { id, turn, messages: [...messages], createdAt };
      },
    };
  };
}

describe("persist-sqlite · 子代理跨实例恢复与回放", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("真实 better-sqlite3 文件库走通 spawn-agent → 挂起 → 跨 runtime 实例恢复 → listSubagents → data-subagent-ref 回放", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runko-sqlite-subagent-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "state.db");

    const parentId = "parent-sqlite";
    const spawnCallId = "call-spawn-sqlite";
    const childGate = createDeferred<string>();
    const childStarted = createDeferred<void>();

    // 实例 1：打开 SQLite 文件库并完成挂起与子会话落盘。
    const db1 = new Database(dbPath);
    await migrate(db1);

    let runtime1Ref: AgentRuntime | undefined;
    const parentFactory1 = createParentSessionFactory(spawnCallId, () => undefined);
    const childFactory1 = createChildSessionFactory(childGate, childStarted);
    const dispatcher1: SubagentDispatcher = {
      async launchChild(link, input) {
        await runtime1Ref?.enqueue(link.childConversationId, input);
      },
      // 模拟跨实例恢复：节点 1 在子会话完成后未唤醒父会话，由节点 2 接手。
      notifyParent: () => Promise.resolve(),
      stopChild: async (childId, reason) => {
        await runtime1Ref?.abort(childId, reason);
      },
    };

    const runtime1Options: RuntimeOptions = {
      agent: {
        model: "test/model",
        builtinTools: false,
        subagents: [{ name: "worker", description: "sqlite worker" }],
      },
      persistence: sqlitePersistence(db1),
      arbitration: sqliteArbitration(db1, { holder: "node-1" }),
      human: { askUser: false },
      suspend: { memoryWindow: 0 },
      subagentDispatcher: dispatcher1,
      sessionFactory: (agent, opts) =>
        opts.subagentDepth !== undefined && opts.subagentDepth > 0
          ? childFactory1(agent, opts)
          : parentFactory1(agent, opts),
      prepareTurn: () => ({}),
    };
    const runtime1 = createAgentRuntime(runtime1Options);
    runtime1Ref = runtime1;

    await runtime1.enqueue(parentId, { text: "delegate over sqlite" });
    await vi.waitFor(async () => {
      const last = foldById(await runtime1.readLedger(parentId)).at(-1);
      expect(last?.metadata?.status).toBe("suspended");
      expect(last?.metadata?.suspended?.reason).toBe("awaiting-subagent");
    });

    await childStarted.promise;
    const linksDuringRun = await runtime1.listSubagents(parentId);
    expect(linksDuringRun).toHaveLength(1);
    const childId = linksDuringRun[0]?.childConversationId ?? "";
    expect(linksDuringRun[0]?.status).toBe("running");

    childGate.resolve("sqlite child completed payload");
    await vi.waitFor(async () => {
      const links = await runtime1.listSubagents(parentId);
      expect(links[0]?.status).toBe("completed");
      expect(links[0]?.summary).toBe("sqlite child completed payload");
    });

    // 关闭第一个 SQLite 连接，彻底模拟重启/跨副本。
    db1.close();

    // 实例 2：重开同一 SQLite 文件库，校验 listSubagents 并恢复父会话。
    const db2 = new Database(dbPath);
    try {
      let resumedSummary = "";
      const parentFactory2 = createParentSessionFactory(spawnCallId, (summary) => {
        resumedSummary = summary;
      });
      const runtime2 = createAgentRuntime({
        agent: {
          model: "test/model",
          builtinTools: false,
          subagents: [{ name: "worker", description: "sqlite worker" }],
        },
        persistence: sqlitePersistence(db2),
        arbitration: sqliteArbitration(db2, { holder: "node-2" }),
        human: { askUser: false },
        suspend: { memoryWindow: 0 },
        sessionFactory: parentFactory2,
        prepareTurn: () => ({}),
      });

      const persistedLinks = await runtime2.listSubagents(parentId);
      expect(persistedLinks).toHaveLength(1);
      expect(persistedLinks[0]?.childConversationId).toBe(childId);
      expect(persistedLinks[0]?.parentConversationId).toBe(parentId);
      expect(persistedLinks[0]?.rootConversationId).toBe(parentId);
      expect(persistedLinks[0]?.agentName).toBe("worker");
      expect(persistedLinks[0]?.depth).toBe(1);
      expect(persistedLinks[0]?.status).toBe("completed");
      expect(persistedLinks[0]?.summary).toBe("sqlite child completed payload");
      expect(persistedLinks[0]?.usage).toEqual({
        inputTokens: 120,
        outputTokens: 30,
        totalTokens: 150,
      });

      await runtime2.notifySubagentSettled(parentId, childId);

      await vi.waitFor(async () => {
        const last = foldById(await runtime2.readLedger(parentId)).at(-1);
        expect(last?.metadata?.status).toBe("completed");
        expect(last?.parts.some((part) => part.type === "text" && part.text === "parent final: sqlite child completed payload")).toBe(true);
      });
      expect(resumedSummary).toBe("sqlite child completed payload");

      // 通过 subscribe 回放校验 data-subagent-ref 与 subagentUsage 已持久化落库。
      const replayedMessages: LedgerMessage[] = [];
      for await (const frame of runtime2.subscribe(parentId, { follow: "turn" })) {
        if (frame.kind === "message") {
          replayedMessages.push(frame.message);
        }
      }
      const folded = foldById(replayedMessages.map((message) => ({ message })));
      const revised = folded.find((msg) => msg.id === "a-suspend-1");
      expect(revised).toBeDefined();

      const refPart = revised?.parts.find(
        (part) => part.type === "data-subagent-ref" && part.id === childId,
      );
      expect(refPart).toMatchObject({
        type: "data-subagent-ref",
        id: childId,
        data: {
          callId: spawnCallId,
          childConversationId: childId,
          agentName: "worker",
          status: "completed",
          usage: {
            inputTokens: 120,
            outputTokens: 30,
            totalTokens: 150,
          },
        },
      });
      expect(revised?.metadata?.subagentUsage).toEqual({
        inputTokens: 120,
        outputTokens: 30,
        totalTokens: 150,
      });
    } finally {
      db2.close();
    }
  });
});
