/**
 * 测试用 Worker，导出两个 Durable Object 类：
 *
 * - `BareObject`：空对象，只用它的存储。一致性套件、方言、仲裁与大部分运行时用例在它里面现造要测的东西。
 * - `AgentObject`：照 README 的写法装好运行时（构造函数 → `createDurableObjectRuntime`，`alarm()` 转调，
 *   RPC 方法用 `framesToStream` 传直播帧）。alarm、真回收、跨 RPC 那几条用它。
 */
import type {
  DrivenSession,
  DrivenTurnOptions,
  Frame,
  SessionFactory,
  SubagentDispatcher,
  SubagentLinkStore,
} from "@runko/agent";
import { memoryPersistence } from "@runko/agent";
import type {
  AgentDefinition,
  RunkoChunk,
  RunkoFS,
  RunkoUIMessage,
  SessionOptions,
  SessionState,
  Settlement,
  ToolContext,
  TurnResult,
} from "@runko/core";
import { DurableObject } from "cloudflare:workers";

import type { DurableObjectRuntime } from "../src/index.js";
import { createDurableObjectRuntime, framesToStream } from "../src/index.js";
import type { FakeSessions } from "./helpers/fake-session.js";
import { createFakeSessionFactory } from "./helpers/fake-session.js";

/** 模型字段永远不会被假 session 用到——只是 `AgentDefinition` 要求它有个值。 */
export const TEST_AGENT: AgentDefinition = { model: "test/model" };

class TestSuspendSignal {
  readonly reason: string;
  constructor(reason: string) {
    this.reason = reason;
  }
}

function createNoopFs(): RunkoFS {
  return {
    readFile: () => Promise.reject(new Error("not used")),
    writeFile: () => Promise.resolve(),
    rm: () => Promise.resolve(),
    mkdir: () => Promise.resolve(),
    readdir: () => Promise.resolve([]),
    stat: () => Promise.reject(new Error("not used")),
    glob: () => Promise.resolve([]),
  };
}

function createToolContext(callId: string, sessionId: string, turn: number, abortSignal: AbortSignal): ToolContext {
  return {
    fs: createNoopFs(),
    abortSignal,
    callId,
    session: { id: sessionId, turn },
    getSkill: () => {
      throw new Error("skills are not used in subagent DO test");
    },
    update: () => undefined,
    suspend(reason: string): never {
      throw new TestSuspendSignal(reason);
    },
  };
}

function requireSubagentStore(): SubagentLinkStore {
  const store = memoryPersistence().subagents;
  if (store === undefined) {
    throw new Error("Expected memoryPersistence() to provide subagents store.");
  }
  return store;
}

/** 模拟跨 DO 共享的外部 SubagentLinkStore（如 D1）。 */
export const sharedSubagentStore: SubagentLinkStore = requireSubagentStore();
const suppressedNotifyChildren = new Set<string>();
const instanceGenerations = new Map<string, number>();

export function suppressChildNotification(childConversationId: string): void {
  suppressedNotifyChildren.add(childConversationId);
}

export function clearSuppressedNotification(childConversationId: string): void {
  suppressedNotifyChildren.delete(childConversationId);
}

interface ChildGate {
  started: Promise<string>;
  markStarted: (prompt: string) => void;
  release: (summary: string) => void;
  released: Promise<string>;
}

function createChildGate(): ChildGate {
  let markStarted: (prompt: string) => void = () => undefined;
  const started = new Promise<string>((resolve) => {
    markStarted = resolve;
  });
  let release: (summary: string) => void = () => undefined;
  const released = new Promise<string>((resolve) => {
    release = resolve;
  });
  return { started, markStarted, release, released };
}

function getAgentIdFromResult(result: unknown): string {
  if (typeof result === "object" && result !== null && "agentId" in result && typeof result.agentId === "string") {
    return result.agentId;
  }
  throw new Error(`Expected spawn-agent result with agentId, got: ${JSON.stringify(result)}`);
}

const SUBAGENT_TEST_AGENT: AgentDefinition = {
  model: "test/model",
  subagents: [{ name: "worker", description: "Parallel DO worker" }],
};

export class BareObject extends DurableObject {}

export class AgentObject extends DurableObject {
  readonly sessions: FakeSessions = createFakeSessionFactory();
  readonly agent: DurableObjectRuntime;
  /** 每次 `live()` 交给帧源的 signal，测试据此确认 cancel 传回来了。 */
  readonly liveSignals: AbortSignal[] = [];

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.agent = createDurableObjectRuntime(ctx, {
      agent: TEST_AGENT,
      prepareTurn: () => ({}),
      sessionFactory: this.sessions.factory,
    });
  }

  async alarm(): Promise<void> {
    await this.agent.alarm();
  }

  async send(conversationId: string, text: string): Promise<string> {
    await this.agent.ready;
    const result = await this.agent.runtime.enqueue(conversationId, { text });
    return result.mode;
  }

  /** 保活空行在测试里调到 50ms，cancel 那条用例不必等 10 秒。 */
  live(conversationId: string, follow: "turn" | "forever" = "turn"): ReadableStream<Uint8Array> {
    return framesToStream(
      (signal): AsyncIterable<Frame> => {
        this.liveSignals.push(signal);
        return this.agent.runtime.subscribe(conversationId, { signal, follow });
      },
      { keepAlive: "50ms" },
    );
  }
}

export class SubagentObject extends DurableObject {
  readonly agent: DurableObjectRuntime;
  readonly generation: number;
  private readonly childGates = new Map<string, ChildGate>();
  private readonly parentMessagesId = new Map<string, string>();
  private readonly envRef: Cloudflare.Env;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.envRef = env;
    const key = ctx.id.toString();
    const nextGen = (instanceGenerations.get(key) ?? 0) + 1;
    instanceGenerations.set(key, nextGen);
    this.generation = nextGen;

    const dispatcher: SubagentDispatcher = {
      launchChild: async (link, input) => {
        const childStub = this.envRef.SUBAGENT.get(this.envRef.SUBAGENT.idFromName(link.childConversationId));
        await childStub.startChild(link.childConversationId, input.text);
      },
      notifyParent: async (parentConversationId, childConversationId) => {
        if (suppressedNotifyChildren.has(childConversationId)) {
          return;
        }
        const parentStub = this.envRef.SUBAGENT.get(this.envRef.SUBAGENT.idFromName(parentConversationId));
        await parentStub.onSubagentSettled(parentConversationId, childConversationId);
      },
      stopChild: async (childConversationId, reason) => {
        const childStub = this.envRef.SUBAGENT.get(this.envRef.SUBAGENT.idFromName(childConversationId));
        await childStub.abortChild(childConversationId, reason);
      },
    };

    this.agent = createDurableObjectRuntime(ctx, {
      agent: SUBAGENT_TEST_AGENT,
      prepareTurn: () => ({}),
      suspend: { memoryWindow: 0 },
      watchdogInterval: "1m",
      subagents: sharedSubagentStore,
      subagentDispatcher: dispatcher,
      sessionFactory: this.createSessionFactory(),
    });
  }

  private getOrCreateChildGate(conversationId: string): ChildGate {
    const existing = this.childGates.get(conversationId);
    if (existing !== undefined) {
      return existing;
    }
    const created = createChildGate();
    this.childGates.set(conversationId, created);
    return created;
  }

  private createSessionFactory(): SessionFactory {
    return (agentDef: AgentDefinition, options: SessionOptions = {}): DrivenSession => {
      const resume = options.resume;
      const messages: RunkoUIMessage[] = resume === undefined ? [] : [...resume.messages];
      const sessionId = resume?.id ?? crypto.randomUUID();
      const createdAt = resume?.createdAt ?? Date.now();
      let turn = resume?.turn ?? 0;
      const isChild = (options.subagentDepth ?? 0) > 0;

      const stream = (input: string, opts?: DrivenTurnOptions): AsyncGenerator<RunkoChunk, TurnResult> => {
        messages.push({ id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text: input }] });
        const signal = opts?.signal ?? new AbortController().signal;
        if (isChild) {
          return this.runChildStream(sessionId, input, messages, () => {
            turn += 1;
            return turn;
          });
        }
        return this.runParentStream(agentDef, sessionId, input, signal, messages, () => {
          turn += 1;
          return turn;
        });
      };

      const settleAndRun = (
        callId: string,
        settlement: Settlement,
        _opts?: DrivenTurnOptions,
      ): AsyncGenerator<RunkoChunk, TurnResult> => {
        return this.runParentResume(callId, settlement, messages, () => {
          turn += 1;
          return turn;
        });
      };

      return {
        stream,
        settleAndRun,
        toJSON(): SessionState {
          return { id: sessionId, turn, messages: [...messages], createdAt };
        },
      };
    };
  }

  private async *runChildStream(
    childId: string,
    prompt: string,
    messages: RunkoUIMessage[],
    nextTurn: () => number,
  ): AsyncGenerator<RunkoChunk, TurnResult> {
    const turn = nextTurn();
    const gate = this.getOrCreateChildGate(childId);
    gate.markStarted(prompt);
    const summary = await gate.released;
    const msgId = `child-msg-${String(turn)}`;
    yield { type: "start", messageId: msgId };
    yield { type: "text-start", id: "t1" };
    yield { type: "text-delta", id: "t1", delta: summary };
    yield { type: "text-end", id: "t1" };
    yield { type: "finish" };
    const metadata = {
      turn,
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      status: "completed" as const,
    };
    messages.push({
      id: msgId,
      role: "assistant",
      parts: [{ type: "text", text: summary }],
      metadata,
    });
    yield { type: "message-metadata", messageMetadata: metadata };
    return { finalResponse: summary, usage: metadata.usage };
  }

  private async *runParentStream(
    agentDef: AgentDefinition,
    parentId: string,
    _prompt: string,
    signal: AbortSignal,
    messages: RunkoUIMessage[],
    nextTurn: () => number,
  ): AsyncGenerator<RunkoChunk, TurnResult> {
    const turn = nextTurn();
    const spawnTool = agentDef.tools?.["spawn-agent"];
    const waitTool = agentDef.tools?.["wait-agent"];
    if (spawnTool === undefined || waitTool === undefined) {
      throw new Error("Expected parent DO agent to include spawn-agent and wait-agent tools.");
    }

    const [res1, res2] = await Promise.all([
      spawnTool.execute(
        { agent: "worker", prompt: "task-1", mode: "async" },
        createToolContext("spawn-1", parentId, turn, signal),
      ),
      spawnTool.execute(
        { agent: "worker", prompt: "task-2", mode: "async" },
        createToolContext("spawn-2", parentId, turn, signal),
      ),
    ]);
    const childIds = [getAgentIdFromResult(res1), getAgentIdFromResult(res2)];

    let suspendedReason: string | undefined;
    try {
      await waitTool.execute(
        { agentIds: childIds },
        createToolContext("wait-1", parentId, turn, signal),
      );
    } catch (error) {
      if (error instanceof TestSuspendSignal) {
        suspendedReason = error.reason;
      } else {
        throw error;
      }
    }

    const msgId = this.parentMessagesId.get(parentId) ?? `parent-wait-${parentId}`;
    this.parentMessagesId.set(parentId, msgId);
    yield { type: "start", messageId: msgId };
    if (suspendedReason !== undefined) {
      const metadata = {
        turn,
        usage: {},
        status: "suspended" as const,
        suspended: { callIds: ["wait-1"], reason: suspendedReason },
      };
      messages.push({
        id: msgId,
        role: "assistant",
        parts: [
          {
            type: "tool-wait-agent",
            toolCallId: "wait-1",
            state: "input-available",
            input: { agentIds: childIds },
          },
        ],
        metadata,
      });
      yield { type: "message-metadata", messageMetadata: metadata };
      return { finalResponse: "", usage: {} };
    }

    const metadata = { turn, usage: {}, status: "completed" as const };
    messages.push({
      id: msgId,
      role: "assistant",
      parts: [{ type: "text", text: "children settled immediately" }],
      metadata,
    });
    yield { type: "message-metadata", messageMetadata: metadata };
    return { finalResponse: "children settled immediately", usage: {} };
  }

  private async *runParentResume(
    callId: string,
    settlement: Settlement,
    messages: RunkoUIMessage[],
    nextTurn: () => number,
  ): AsyncGenerator<RunkoChunk, TurnResult> {
    const turn = nextTurn();
    const lastIdx = messages.length - 1;
    const prev = messages[lastIdx];
    if (prev === undefined) {
      throw new Error("Expected suspended assistant message to resume.");
    }
    const output = settlement.kind === "output" ? settlement.output : { error: "unexpected settlement" };
    const updatedParts = prev.parts.map((part) => {
      if (part.type === "tool-wait-agent" && part.toolCallId === callId) {
        return {
          type: "tool-wait-agent" as const,
          toolCallId: callId,
          state: "output-available" as const,
          input: part.input,
          output,
        };
      }
      return part;
    });
    const finalText = `parent settled: ${JSON.stringify(output)}`;
    const metadata = { turn, usage: {}, status: "completed" as const };
    messages[lastIdx] = {
      ...prev,
      parts: [...updatedParts, { type: "text", text: finalText }],
      metadata,
    };
    yield { type: "start", messageId: prev.id };
    yield { type: "text-start", id: "t-resume" };
    yield { type: "text-delta", id: "t-resume", delta: finalText };
    yield { type: "text-end", id: "t-resume" };
    yield { type: "finish" };
    yield { type: "message-metadata", messageMetadata: metadata };
    return { finalResponse: finalText, usage: {} };
  }

  async alarm(): Promise<void> {
    await this.agent.alarm();
  }

  async startParent(conversationId: string, text: string): Promise<string> {
    await this.agent.ready;
    const result = await this.agent.runtime.enqueue(conversationId, { text });
    return result.mode;
  }

  async startChild(conversationId: string, text: string): Promise<string> {
    await this.agent.ready;
    const result = await this.agent.runtime.enqueue(conversationId, { text });
    return result.mode;
  }

  async abortChild(conversationId: string, reason: string): Promise<boolean> {
    await this.agent.ready;
    return await this.agent.runtime.abort(conversationId, reason);
  }

  async waitForChildStarted(conversationId: string): Promise<string> {
    return await this.getOrCreateChildGate(conversationId).started;
  }

  releaseChild(conversationId: string, summary: string): void {
    this.getOrCreateChildGate(conversationId).release(summary);
  }

  async onSubagentSettled(parentConversationId: string, childConversationId: string): Promise<void> {
    await this.agent.onSubagentSettled(parentConversationId, childConversationId);
  }
}

export default {
  fetch(): Response {
    return new Response("runko durable-object test worker");
  },
};
