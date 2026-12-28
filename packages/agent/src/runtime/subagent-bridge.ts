/**
 * 完整档[子代理](../../../../docs/terms.md)桥接层（docs/logic/orchestration/tech/subagent.md §4）。
 *
 * 负责三件事：
 * 1. [同节点亲和](../../../../docs/terms.md)默认派发器 `createLocalSubagentDispatcher`（可被平台路由宿主替换）；
 * 2. 进程内轻索引：`parentFs` 引用计数、动态角色元信息、`forkContext` 暂存前缀、内存窗口等待器与按根会话串行化的并发闸门锁；
 * 3. 子会话收尾 / 孤儿恢复 / 级联停止 / 外部通知的状态更新与父会话唤醒。
 */
import { pendingCallIds } from "@runko/core";
import type {
  JsonValue,
  RunkoFS,
  RunkoMessageMetadata,
  RunkoUIMessage,
  SubagentHitlPolicy,
  SubagentPhase,
  SubagentProgressData,
  SubagentWorkspaceMode,
  Usage,
} from "@runko/core";
import { z } from "zod";

import type { Logger } from "../logger.js";
import { describeError } from "../logger.js";
import type {
  Persistence,
  SubagentEscalation,
  SubagentLink,
  SubagentLinkStore,
  SubagentStatus,
} from "../persistence.js";
import type { StreamFanout } from "../stream.js";
import type { EnqueueResult, TurnInput, TurnStatus } from "../types.js";
import type { RuntimeContext } from "./context.js";
import { classifyPendingCalls, readLedgerEnd } from "./interrupted-marker.js";
import type { PendingCallInfo } from "./interrupted-marker.js";
import type { ActiveTurn, PendingSubagentWait, SubagentWaitOutcome } from "./registry.js";
import type { SuspendReason } from "./reasons.js";

const LOG_SCOPE = "agent:subagent";

const waitAgentInputSchema = z.object({
  agentIds: z.array(z.string().min(1)).min(1),
});

/** 跨宿主派发接口：Node 多副本默认强制同节点亲和直调，Cloudflare DO / Vercel 可注入替换。 */
export interface SubagentDispatcher {
  /** 启动一个已落盘的[子会话](../../../../docs/terms.md)。 */
  launchChild(link: SubagentLink, input: TurnInput): Promise<void>;
  /** 子会话到达终态或进入 `awaiting-parent` 后，尝试唤醒父会话。 */
  notifyParent(parentConversationId: string, childConversationId: string): Promise<void>;
  /** 停止一个活跃子会话（同节点直调本地 abort；未命中时递归收口后代与状态）。 */
  stopChild(childConversationId: string, reason: string): Promise<void>;
}

/** 面向工具返回与父恢复结清的精炼子代理结果摘要。 */
export interface SubagentOutcomeSummary {
  agentId: string;
  agent: string;
  status: SubagentStatus;
  summary: string;
  durationMs?: number;
  usage?: Usage;
  escalation?: SubagentEscalation;
}

/** 同节点创建子会话时缓存的角色隔离策略，供动态注入的 `subagents` 在子装配前读取。 */
export interface SubagentRoleMeta {
  workspaceMode: SubagentWorkspaceMode;
  hitl: SubagentHitlPolicy;
}

/** 判定状态是否已进入终态（`suspended` 与 `handed-over` 都不是终态）。 */
export function isTerminalSubagentStatus(status: SubagentStatus): status is "completed" | "failed" | "aborted" {
  return status === "completed" || status === "failed" || status === "aborted";
}

/** 判定状态是否仍处于活跃或挂起态。 */
export function isActiveSubagentStatus(status: SubagentStatus): boolean {
  return !isTerminalSubagentStatus(status);
}

/** 判定一组被等待的子会话是否已满足唤醒父会话条件（全终态，或任一上报 `awaiting-parent`）。 */
export function isSubagentCallReady(links: readonly SubagentLink[]): boolean {
  if (links.length === 0) {return false;}
  return links.every((link) => isTerminalSubagentStatus(link.status)) || links.some((link) => link.status === "awaiting-parent");
}

function defaultSummaryForStatus(status: SubagentStatus, agentName: string): string {
  if (status === "completed") {return `Subagent "${agentName}" finished with no text response.`;}
  if (status === "aborted") {return `Subagent "${agentName}" was aborted before completing.`;}
  if (status === "failed") {return `Subagent "${agentName}" failed before completing.`;}
  if (status === "awaiting-parent") {return `Subagent "${agentName}" is waiting for a reply from the parent agent.`;}
  if (status === "awaiting-human") {return `Subagent "${agentName}" is waiting for human approval or input.`;}
  return `Subagent "${agentName}" is still running.`;
}

function sumOptional(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined && b === undefined) {return undefined;}
  return (a ?? 0) + (b ?? 0);
}

/** 累加两份 token 用量；两边皆缺席的字段保持 `undefined`。 */
export function mergeUsage(a: Usage | undefined, b: Usage | undefined): Usage | undefined {
  if (a === undefined && b === undefined) {return undefined;}
  const merged: Usage = {
    ...(sumOptional(a?.inputTokens, b?.inputTokens) !== undefined ? { inputTokens: sumOptional(a?.inputTokens, b?.inputTokens) } : {}),
    ...(sumOptional(a?.outputTokens, b?.outputTokens) !== undefined ? { outputTokens: sumOptional(a?.outputTokens, b?.outputTokens) } : {}),
    ...(sumOptional(a?.totalTokens, b?.totalTokens) !== undefined ? { totalTokens: sumOptional(a?.totalTokens, b?.totalTokens) } : {}),
    ...(sumOptional(a?.cachedInputTokens, b?.cachedInputTokens) !== undefined
      ? { cachedInputTokens: sumOptional(a?.cachedInputTokens, b?.cachedInputTokens) }
      : {}),
  };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/** 将 `Usage` 转为纯 JSON 对象（不含 `undefined` 键）。 */
export function usageToJson(usage: Usage | undefined): { [key: string]: JsonValue } | undefined {
  if (usage === undefined) {return undefined;}
  const obj: { [key: string]: JsonValue } = {};
  if (usage.inputTokens !== undefined) {obj.inputTokens = usage.inputTokens;}
  if (usage.outputTokens !== undefined) {obj.outputTokens = usage.outputTokens;}
  if (usage.totalTokens !== undefined) {obj.totalTokens = usage.totalTokens;}
  if (usage.cachedInputTokens !== undefined) {obj.cachedInputTokens = usage.cachedInputTokens;}
  return Object.keys(obj).length > 0 ? obj : undefined;
}

/** 将 `SubagentLink` 规整为面向父模型与恢复结清的摘要结构。 */
export function formatSubagentSummary(link: SubagentLink): SubagentOutcomeSummary {
  const durationMs = link.settledAt !== undefined ? Math.max(0, link.settledAt - link.createdAt) : undefined;
  return {
    agentId: link.childConversationId,
    agent: link.agentName,
    status: link.status,
    summary: link.summary ?? defaultSummaryForStatus(link.status, link.agentName),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(link.usage !== undefined ? { usage: link.usage } : {}),
    ...(link.escalation !== undefined ? { escalation: link.escalation } : {}),
  };
}

/** 将摘要规整为严格 JSON 值，供工具返回与 `Settlement` 使用。 */
export function summaryToJson(summary: SubagentOutcomeSummary): { [key: string]: JsonValue } {
  const usage = usageToJson(summary.usage);
  const out: { [key: string]: JsonValue } = {
    agentId: summary.agentId,
    agent: summary.agent,
    status: summary.status,
    summary: summary.summary,
  };
  if (summary.durationMs !== undefined) {out.durationMs = summary.durationMs;}
  if (usage !== undefined) {out.usage = usage;}
  if (summary.escalation !== undefined) {
    out.escalation = {
      childCallId: summary.escalation.childCallId,
      question: summary.escalation.question,
      ...(summary.escalation.options !== undefined ? { options: summary.escalation.options } : {}),
      requestedAt: summary.escalation.requestedAt,
    };
  }
  return out;
}

/** 汇总已折叠账本消息中的全部 `usage` 与 `subagentUsage`。 */
export function aggregateChildUsage(messages: readonly RunkoUIMessage[]): Usage | undefined {
  let total: Usage | undefined;
  for (const message of messages) {
    total = mergeUsage(total, message.metadata?.usage);
    total = mergeUsage(total, message.metadata?.subagentUsage);
  }
  return total;
}

/** 从消息数组末尾往前提取最后一条有效 assistant 文本。 */
export function extractLastAssistantText(messages: readonly RunkoUIMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role !== "assistant") {continue;}
    let text = "";
    for (const part of message.parts) {
      if (part.type === "text") {text += part.text;}
    }
    const trimmed = text.trim();
    if (trimmed.length > 0) {return trimmed;}
  }
  return undefined;
}

function extractLastErrorMessage(messages: readonly RunkoUIMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role !== "assistant") {continue;}
    const errMsg = message.metadata?.error?.message;
    if (errMsg !== undefined && errMsg.length > 0) {return errMsg;}
  }
  return undefined;
}

/**
 * 裁剪父活跃消息作 `forkContext: true` 子会话只读前缀：
 * 去除尾部悬空工具调用与父轮用量/轮号元数据，防止 HTTP 400 与重复计入用量。
 */
export function buildForkedPrefix(messages: readonly RunkoUIMessage[]): RunkoUIMessage[] {
  let end = messages.length;
  while (end > 0) {
    const candidate = messages[end - 1];
    if (candidate === undefined || pendingCallIds([candidate]).length === 0) {break;}
    end -= 1;
  }
  const result: RunkoUIMessage[] = [];
  for (let i = 0; i < end; i += 1) {
    const msg = messages[i];
    if (msg === undefined || msg.parts.length === 0) {continue;}
    const clonedParts = msg.parts.map((part) => ({ ...part }));
    if (msg.metadata === undefined) {
      result.push({ id: msg.id, role: msg.role, parts: clonedParts });
      continue;
    }
    const {
      usage: _usage,
      subagentUsage: _subagentUsage,
      turn: _turn,
      durationMs: _durationMs,
      toolDurationMs: _toolDurationMs,
      lastStepInputTokens: _lastStepInputTokens,
      suspended: _suspended,
      handedOver: _handedOver,
      ...rest
    } = msg.metadata;
    const cleanMeta: RunkoMessageMetadata = rest;
    result.push({
      id: msg.id,
      role: msg.role,
      parts: clonedParts,
      ...(Object.keys(cleanMeta).length > 0 ? { metadata: cleanMeta } : {}),
    });
  }
  return result;
}

/** 安全解析悬空 `wait-agent` 调用入参中的 `agentIds`（按首次出现顺序去重）。 */
export function parseWaitAgentIds(input: unknown): string[] | undefined {
  const parsed = waitAgentInputSchema.safeParse(input);
  if (!parsed.success) {return undefined;}
  return dedupeIds(parsed.data.agentIds);
}

/** 保持首次出现顺序去重字符串列表。 */
export function dedupeIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of ids) {
    if (seen.has(id)) {continue;}
    seen.add(id);
    result.push(id);
  }
  return result;
}

export type PendingSubagentLinksRead =
  | { kind: "ok"; links: SubagentLink[] }
  | { kind: "empty" }
  | { kind: "invalid" }
  | { kind: "missing"; missingIds: string[] };

/** 按悬空调用类型（`spawn-agent` / `wait-agent`）从 `SubagentLinkStore` 读取对应关联。 */
export async function readPendingSubagentLinks(
  store: SubagentLinkStore,
  parentConversationId: string,
  call: PendingCallInfo,
): Promise<PendingSubagentLinksRead> {
  if (call.toolName === "spawn-agent") {
    const links = await store.getByParentCall(parentConversationId, call.callId);
    return links.length === 0 ? { kind: "empty" } : { kind: "ok", links };
  }
  const agentIds = parseWaitAgentIds(call.input);
  if (agentIds === undefined) {return { kind: "invalid" };}
  const fetched = await store.getMany(agentIds);
  const byId = new Map(fetched.map((link) => [link.childConversationId, link]));
  const ordered: SubagentLink[] = [];
  const missingIds: string[] = [];
  for (const id of agentIds) {
    const link = byId.get(id);
    if (link === undefined || link.parentConversationId !== parentConversationId) {
      missingIds.push(id);
    } else {
      ordered.push(link);
    }
  }
  if (missingIds.length > 0) {return { kind: "missing", missingIds };}
  return { kind: "ok", links: ordered };
}

export function foldMessagesById(entries: readonly { message: RunkoUIMessage }[]): RunkoUIMessage[] {
  const positions = new Map<string, number>();
  const folded: RunkoUIMessage[] = [];
  for (const entry of entries) {
    const at = positions.get(entry.message.id);
    if (at === undefined) {
      positions.set(entry.message.id, folded.length);
      folded.push(entry.message);
    } else {
      folded[at] = entry.message;
    }
  }
  return folded;
}

export interface LocalDispatcherDeps {
  enqueue: (conversationId: string, input: TurnInput) => Promise<EnqueueResult>;
  advance: (conversationId: string) => Promise<void>;
  abort: (conversationId: string, reason?: string) => Promise<boolean>;
  persistence: Persistence;
  logger: Logger;
  publishProgress: (parentConversationId: string, data: SubagentProgressData) => void;
  onChildStopped?: (childConversationId: string) => void;
}

/**
 * 默认同节点亲和派发器：直接在当前进程 `AgentRuntime` 上 `enqueue` / `advance` / `abort`。
 * 严禁跨节点主动派发；仅挂起恢复与节点下线交权时由仲裁机制自然跨副本。
 */
export function createLocalSubagentDispatcher(deps: LocalDispatcherDeps): SubagentDispatcher {
  const stopDescendantsFallback = async (parentId: string, reason: string, visited: Set<string>): Promise<void> => {
    const store = deps.persistence.subagents;
    if (store === undefined) {return;}
    const activeChildren = await store.listActiveByParent(parentId);
    for (const child of activeChildren) {
      if (visited.has(child.childConversationId)) {continue;}
      await stopOne(child.childConversationId, reason, visited);
    }
  };

  const stopOne = async (childConversationId: string, reason: string, visited: Set<string>): Promise<void> => {
    if (visited.has(childConversationId)) {return;}
    visited.add(childConversationId);
    const stopped = await deps.abort(childConversationId, reason);
    if (stopped) {return;}

    // 本地未命中活跃轮（例如已挂起或在崩溃残留态）：清空队列、递归收口后代并写回中止状态。
    await deps.persistence.queue.clear(childConversationId).catch((error: unknown) => {
      deps.logger.warn(LOG_SCOPE, "failed to clear child queue while stopping", {
        childConversationId,
        error: describeError(error),
      });
    });
    await stopDescendantsFallback(childConversationId, reason, visited);

    const store = deps.persistence.subagents;
    if (store === undefined) {return;}
    const link = await store.get(childConversationId);
    if (link === undefined || !isActiveSubagentStatus(link.status)) {return;}
    const updated = await store.updateStatus(childConversationId, {
      status: "aborted",
      escalation: undefined,
      summary: reason,
      settledAt: Date.now(),
    });
    if (updated) {
      deps.onChildStopped?.(childConversationId);
      deps.publishProgress(link.parentConversationId, {
        callId: link.parentCallId,
        childConversationId,
        agentName: link.agentName,
        phase: "aborted",
        text: reason,
      });
    }
  };

  return {
    async launchChild(link, input) {
      const result = await deps.enqueue(link.childConversationId, input);
      if (result.mode !== "rejected") {return;}
      // 已被其他节点持有时保持原状态，由持有节点完成收尾。
      if (result.reason === "held_by_other") {return;}
      const store = deps.persistence.subagents;
      if (store !== undefined) {
        await store.updateStatus(link.childConversationId, {
          status: "failed",
          escalation: undefined,
          summary: result.message,
          settledAt: Date.now(),
        });
      }
      deps.publishProgress(link.parentConversationId, {
        callId: link.parentCallId,
        childConversationId: link.childConversationId,
        agentName: link.agentName,
        phase: "failed",
        text: result.message,
      });
      await deps.advance(link.parentConversationId).catch((error: unknown) => {
        deps.logger.warn(LOG_SCOPE, "failed to notify parent after child launch rejection", {
          parentConversationId: link.parentConversationId,
          childConversationId: link.childConversationId,
          error: describeError(error),
        });
      });
    },

    async notifyParent(parentConversationId) {
      await deps.advance(parentConversationId);
    },

    async stopChild(childConversationId, reason) {
      await stopOne(childConversationId, reason, new Set());
    },
  };
}

export interface SubagentBridgeOptions {
  persistence: Persistence;
  stream: StreamFanout;
  logger: Logger;
  memoryWindowMs: number;
  getDispatcher: () => SubagentDispatcher;
  advanceParent: (parentConversationId: string) => Promise<void>;
}

/**
 * 进程内子代理状态协调器：管理同节点 `parentFs`、暂存前缀、内存等待器与收尾唤醒。
 */
export class SubagentBridge {
  private readonly opts: SubagentBridgeOptions;
  private readonly parentFsByConversation = new Map<string, RunkoFS>();
  private readonly parentFsRefs = new Map<string, number>();
  private readonly childParentByChild = new Map<string, string>();
  private readonly roleMetaByChild = new Map<string, SubagentRoleMeta>();
  private readonly forkedPrefixByChild = new Map<string, RunkoUIMessage[]>();
  private readonly waitersByChild = new Map<string, Set<PendingSubagentWait>>();
  private readonly spawnLocksByRoot = new Map<string, Promise<void>>();
  private readonly statusChains = new Map<string, Promise<void>>();
  private readonly inFlightStops = new Set<string>();

  constructor(opts: SubagentBridgeOptions) {
    this.opts = opts;
  }

  /** 进入父轮装配后登记本节点 `fs` 并增加一次引用计数。 */
  enterParentTurn(conversationId: string, fs: RunkoFS | undefined): void {
    if (fs === undefined) {return;}
    this.parentFsByConversation.set(conversationId, fs);
    this.parentFsRefs.set(conversationId, (this.parentFsRefs.get(conversationId) ?? 0) + 1);
  }

  /** 退出父轮时释放引用计数；无活跃父轮且无活跃子会话时清理 `parentFs`。 */
  leaveParentTurn(conversationId: string): void {
    this.decrementParentFsRef(conversationId);
  }

  /** 为刚派发或续聊的子会话持有父 `fs` 引用，避免父轮先结束时子装配丢失 `parentFs`。 */
  retainParentFsForChild(parentConversationId: string, childConversationId: string): void {
    if (!this.parentFsByConversation.has(parentConversationId)) {return;}
    const existingParent = this.childParentByChild.get(childConversationId);
    if (existingParent === parentConversationId) {return;}
    if (existingParent !== undefined) {this.decrementParentFsRef(existingParent);}
    this.childParentByChild.set(childConversationId, parentConversationId);
    this.parentFsRefs.set(parentConversationId, (this.parentFsRefs.get(parentConversationId) ?? 0) + 1);
  }

  /** 释放子会话持有的父 `fs` 引用。 */
  releaseParentFsForChild(childConversationId: string): void {
    const parentConversationId = this.childParentByChild.get(childConversationId);
    if (parentConversationId === undefined) {return;}
    this.childParentByChild.delete(childConversationId);
    this.decrementParentFsRef(parentConversationId);
  }

  /** 获取同节点父会话当前的 `RunkoFS`（若仍在内存中）。 */
  getParentFs(parentConversationId: string): RunkoFS | undefined {
    return this.parentFsByConversation.get(parentConversationId);
  }

  private decrementParentFsRef(parentConversationId: string): void {
    const current = this.parentFsRefs.get(parentConversationId);
    if (current === undefined) {return;}
    if (current <= 1) {
      this.parentFsRefs.delete(parentConversationId);
      this.parentFsByConversation.delete(parentConversationId);
      return;
    }
    this.parentFsRefs.set(parentConversationId, current - 1);
  }

  rememberRole(childConversationId: string, meta: SubagentRoleMeta): void {
    this.roleMetaByChild.set(childConversationId, meta);
  }

  getRole(childConversationId: string): SubagentRoleMeta | undefined {
    return this.roleMetaByChild.get(childConversationId);
  }

  forgetRole(childConversationId: string): void {
    this.roleMetaByChild.delete(childConversationId);
  }

  stageForkedPrefix(childConversationId: string, messages: RunkoUIMessage[]): void {
    if (messages.length === 0) {return;}
    this.forkedPrefixByChild.set(childConversationId, messages);
  }

  takeForkedPrefix(childConversationId: string): RunkoUIMessage[] | undefined {
    const staged = this.forkedPrefixByChild.get(childConversationId);
    if (staged !== undefined) {this.forkedPrefixByChild.delete(childConversationId);}
    return staged;
  }

  /** 按根会话串行化并发计数与建行，防止同一步并行 `spawn-agent` 击穿 `maxConcurrent`。 */
  async withRootSpawnLock<T>(rootConversationId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.spawnLocksByRoot.get(rootConversationId) ?? Promise.resolve();
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = previous.then(() => gate);
    this.spawnLocksByRoot.set(rootConversationId, next);
    await previous;
    try {
      return await run();
    } finally {
      release();
      if (this.spawnLocksByRoot.get(rootConversationId) === next) {
        this.spawnLocksByRoot.delete(rootConversationId);
      }
    }
  }

  /** 按子会话串行化 `SubagentLink.status` 更新，避免 `awaiting-human` / `running` / 终态乱序覆盖。 */
  private serializeStatusUpdate(childConversationId: string, run: () => Promise<void>): Promise<void> {
    const previous = this.statusChains.get(childConversationId) ?? Promise.resolve();
    const next = previous.then(run, run);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.statusChains.set(childConversationId, tail);
    void tail.then(() => {
      if (this.statusChains.get(childConversationId) === tail) {
        this.statusChains.delete(childConversationId);
      }
    });
    return next;
  }

  /** 子会话进入 `bubble` 审批/提问等待态：同步登记写入、更新关联并向父流冒泡瞬态进度帧。 */
  markChildAwaitingHuman(turn: ActiveTurn, link: SubagentLink, text: string): void {
    const store = this.opts.persistence.subagents;
    if (store === undefined) {return;}
    const childId = link.childConversationId;
    turn.subagentLink = { ...link, status: "awaiting-human" };
    this.publishProgress(link.parentConversationId, {
      callId: link.parentCallId,
      childConversationId: childId,
      agentName: link.agentName,
      phase: "awaiting-human",
      text,
    });
    const write = this.serializeStatusUpdate(childId, async () => {
      try {
        const latest = await store.get(childId);
        if (latest?.status === "running") {
          await store.updateStatus(childId, { status: "awaiting-human" });
        }
      } catch (error) {
        this.opts.logger.warn(LOG_SCOPE, "failed to mark subagent awaiting-human", {
          childConversationId: childId,
          error: describeError(error),
        });
      }
    });
    turn.decisionWrites.push(write);
  }

  /** 子会话从 `awaiting-human` / `awaiting-parent` 恢复执行时，切回 `running` 并通知父流。 */
  async markChildRunning(turn: ActiveTurn, link: SubagentLink, text: string): Promise<void> {
    const store = this.opts.persistence.subagents;
    if (store === undefined) {return;}
    const childId = link.childConversationId;
    let transitioned = false;
    await this.serializeStatusUpdate(childId, async () => {
      try {
        const latest = await store.get(childId);
        if (latest !== undefined && (latest.status === "awaiting-human" || latest.status === "awaiting-parent")) {
          const updated = await store.updateStatus(childId, {
            status: "running",
            ...(latest.status === "awaiting-parent" ? { escalation: undefined } : {}),
          });
          transitioned = updated;
          if (updated) {
            const { escalation: _cleared, ...rest } = latest;
            turn.subagentLink = { ...rest, status: "running" };
          }
        }
      } catch (error) {
        this.opts.logger.warn(LOG_SCOPE, "failed to mark subagent running", {
          childConversationId: childId,
          error: describeError(error),
        });
      }
    });
    if (transitioned) {
      this.publishProgress(link.parentConversationId, {
        callId: link.parentCallId,
        childConversationId: childId,
        agentName: link.agentName,
        phase: "running",
        text,
      });
    }
  }

  /** `escalate` 模式下将待父代答问题写入 `SubagentLink` 并置为 `awaiting-parent`。 */
  async markChildAwaitingParent(
    turn: ActiveTurn,
    link: SubagentLink,
    escalation: SubagentEscalation,
  ): Promise<boolean> {
    const store = this.opts.persistence.subagents;
    if (store === undefined) {return false;}
    const childId = link.childConversationId;
    let updated = false;
    const write = this.serializeStatusUpdate(childId, async () => {
      updated = await store.updateStatus(childId, {
        status: "awaiting-parent",
        escalation,
      });
      if (updated) {
        turn.subagentLink = { ...link, status: "awaiting-parent", escalation };
      }
    });
    turn.decisionWrites.push(write.then(() => undefined, () => undefined));
    await write;
    return updated;
  }

  /** 向父直播流推送瞬态 `data-subagent-progress` 帧（不落账本）。 */
  publishProgress(parentConversationId: string, data: SubagentProgressData): void {
    this.opts.stream.publish(parentConversationId, {
      kind: "chunk",
      chunk: {
        type: "data-subagent-progress",
        id: data.childConversationId,
        data,
        transient: true,
      },
    });
  }

  /** 在 `suspend.memoryWindow` 内等待指定子会话齐活；超窗、`memoryWindow === 0` 或交权时返回挂起。 */
  async waitForSubagents(parentTurn: ActiveTurn, childIds: readonly string[]): Promise<SubagentWaitOutcome> {
    const store = this.opts.persistence.subagents;
    const uniqueIds = dedupeIds(childIds);
    if (store === undefined || uniqueIds.length === 0) {
      return { outcome: "settled", links: [] };
    }
    if (parentTurn.aborted) {return { outcome: "aborted" };}
    if (parentTurn.suspending !== undefined || parentTurn.handoverController.signal.aborted) {
      parentTurn.suspending ??= "awaiting-subagent";
      return { outcome: "suspended", reason: "awaiting-subagent" };
    }
    if (this.opts.memoryWindowMs === 0) {
      parentTurn.suspending ??= "awaiting-subagent";
      return { outcome: "suspended", reason: "awaiting-subagent" };
    }

    return await new Promise<SubagentWaitOutcome>((resolve) => {
      const wait: PendingSubagentWait = {
        childIds: uniqueIds,
        resolve: (outcome) => {
          cleanup();
          resolve(outcome);
        },
        timer: undefined,
        settled: false,
      };

      const onAbort = (): void => {
        this.finishWait(parentTurn, wait, { outcome: "aborted" });
      };
      const onHandover = (): void => {
        parentTurn.suspending ??= "awaiting-subagent";
        this.finishWait(parentTurn, wait, { outcome: "suspended", reason: "awaiting-subagent" });
      };
      const cleanup = (): void => {
        if (wait.timer !== undefined) {
          clearTimeout(wait.timer);
          wait.timer = undefined;
        }
        parentTurn.abortController.signal.removeEventListener("abort", onAbort);
        parentTurn.handoverController.signal.removeEventListener("abort", onHandover);
        parentTurn.pendingSubagentWaits.delete(wait);
        for (const id of wait.childIds) {
          const set = this.waitersByChild.get(id);
          if (set === undefined) {continue;}
          set.delete(wait);
          if (set.size === 0) {this.waitersByChild.delete(id);}
        }
      };

      // 先同步登记再异步查表，封死「查表期间子会话恰好完结」的丢唤醒竞态。
      parentTurn.pendingSubagentWaits.add(wait);
      for (const id of uniqueIds) {
        const set = this.waitersByChild.get(id) ?? new Set<PendingSubagentWait>();
        set.add(wait);
        this.waitersByChild.set(id, set);
      }
      parentTurn.abortController.signal.addEventListener("abort", onAbort, { once: true });
      parentTurn.handoverController.signal.addEventListener("abort", onHandover, { once: true });
      wait.timer = setTimeout(() => {
        parentTurn.suspending ??= "awaiting-subagent";
        this.finishWait(parentTurn, wait, { outcome: "suspended", reason: "awaiting-subagent" });
      }, this.opts.memoryWindowMs);

      if (parentTurn.aborted) {
        onAbort();
        return;
      }
      if (parentTurn.handoverController.signal.aborted) {
        onHandover();
        return;
      }
      void this.tryResolveWait(parentTurn, wait);
    });
  }

  /** 将当前轮所有内存子代理等待项解成挂起。 */
  suspendTurn(turn: ActiveTurn, reason: SuspendReason): void {
    turn.suspending ??= reason;
    for (const wait of [...turn.pendingSubagentWaits]) {
      this.finishWait(turn, wait, { outcome: "suspended", reason: "awaiting-subagent" });
    }
  }

  /** 用户停止父轮时立即解开全部内存子代理等待项。 */
  cancelPendingWaits(turn: ActiveTurn): void {
    for (const wait of [...turn.pendingSubagentWaits]) {
      this.finishWait(turn, wait, { outcome: "aborted" });
    }
  }

  private finishWait(turn: ActiveTurn | undefined, wait: PendingSubagentWait, outcome: SubagentWaitOutcome): void {
    if (wait.settled) {return;}
    wait.settled = true;
    turn?.pendingSubagentWaits.delete(wait);
    wait.resolve(outcome);
  }

  private async tryResolveWait(turn: ActiveTurn | undefined, wait: PendingSubagentWait): Promise<void> {
    if (wait.settled) {return;}
    const store = this.opts.persistence.subagents;
    if (store === undefined) {
      this.finishWait(turn, wait, { outcome: "settled", links: [] });
      return;
    }
    try {
      const fetched = await store.getMany(wait.childIds);
      if (wait.settled) {return;}
      const byId = new Map(fetched.map((link) => [link.childConversationId, link]));
      const ordered: SubagentLink[] = [];
      for (const id of wait.childIds) {
        const link = byId.get(id);
        if (link !== undefined) {ordered.push(link);}
      }
      if (ordered.length === wait.childIds.length && isSubagentCallReady(ordered)) {
        this.finishWait(turn, wait, { outcome: "settled", links: ordered });
      }
    } catch (error) {
      this.opts.logger.warn(LOG_SCOPE, "failed to evaluate subagent waiter", { error: describeError(error) });
    }
  }

  /** 唤醒监听该子会话的全部内存等待器；返回本进程是否存在活跃等待器。 */
  wakeWaiters(childConversationId: string): boolean {
    const waiters = this.waitersByChild.get(childConversationId);
    if (waiters === undefined || waiters.size === 0) {return false;}
    for (const wait of [...waiters]) {
      void this.tryResolveWait(undefined, wait);
    }
    return true;
  }

  /** 安全调用派发器唤醒父会话，异常只记日志以免破坏子会话收尾。 */
  async notifyParentSafe(parentConversationId: string, childConversationId: string): Promise<void> {
    try {
      await this.opts.getDispatcher().notifyParent(parentConversationId, childConversationId);
    } catch (error) {
      this.opts.logger.warn(LOG_SCOPE, "failed to notify parent of settled subagent", {
        parentConversationId,
        childConversationId,
        error: describeError(error),
      });
    }
  }

  /** 子会话单轮结束时汇总终态、用量与摘要，更新关联并通知父会话或唤醒等待器。 */
  async onChildTurnSettled(
    ctx: RuntimeContext,
    childConversationId: string,
    status: TurnStatus,
    turnMessages: readonly RunkoUIMessage[],
  ): Promise<void> {
    const store = ctx.persistence.subagents;
    if (store === undefined) {return;}
    const pendingWrite = this.statusChains.get(childConversationId);
    if (pendingWrite !== undefined) {await pendingWrite;}
    const link = await store.get(childConversationId);
    if (link === undefined) {return;}

    // `handed-over` 与 `suspended` 都不是终态，绝不提前标记完结。
    if (status === "handed-over") {
      this.releaseParentFsForChild(childConversationId);
      return;
    }

    if (status === "suspended") {
      if (link.status === "awaiting-parent") {
        this.publishProgress(link.parentConversationId, {
          callId: link.parentCallId,
          childConversationId,
          agentName: link.agentName,
          phase: "awaiting-parent",
          text: link.escalation?.question ?? defaultSummaryForStatus("awaiting-parent", link.agentName),
        });
        if (!this.wakeWaiters(childConversationId)) {
          await this.notifyParentSafe(link.parentConversationId, childConversationId);
        }
        return;
      }
      if (link.status !== "running") {return;}
      const tail = await readLedgerEnd(ctx.persistence, childConversationId);
      const pendingKind = classifyPendingCalls(tail);
      if (pendingKind === "awaiting_human" || pendingKind === "mixed") {
        const pendingDecisions = await ctx.persistence.decisions.listPending(childConversationId);
        if (pendingDecisions.length === 0) {return;}
        let transitioned = false;
        await this.serializeStatusUpdate(childConversationId, async () => {
          const latest = await store.get(childConversationId);
          if (latest?.status === "running") {
            transitioned = await store.updateStatus(childConversationId, { status: "awaiting-human" });
          }
        });
        if (transitioned) {
          this.publishProgress(link.parentConversationId, {
            callId: link.parentCallId,
            childConversationId,
            agentName: link.agentName,
            phase: "awaiting-human",
            text: defaultSummaryForStatus("awaiting-human", link.agentName),
          });
        }
      }
      return;
    }

    const terminalStatus: "completed" | "failed" | "aborted" =
      status === "completed" ? "completed" : status === "interrupted" ? "aborted" : "failed";

    const entries = await ctx.persistence.ledger.read(childConversationId);
    const folded = foldMessagesById(entries);
    const usage = aggregateChildUsage(folded);
    const extracted =
      extractLastAssistantText(turnMessages) ??
      extractLastAssistantText(folded) ??
      extractLastErrorMessage(turnMessages) ??
      extractLastErrorMessage(folded);
    const summary = extracted ?? defaultSummaryForStatus(terminalStatus, link.agentName);

    let effectiveStatus: "completed" | "failed" | "aborted" = terminalStatus;
    let effectiveSummary = summary;
    await this.serializeStatusUpdate(childConversationId, async () => {
      const latest = await store.get(childConversationId);
      if (latest === undefined) {return;}
      // 若已由 `stop-agent` 或级联停止提前标成 `aborted`，保留中止状态与摘要，仅补充最终用量。
      effectiveStatus = latest.status === "aborted" ? "aborted" : terminalStatus;
      effectiveSummary = latest.status === "aborted" && latest.summary !== undefined ? latest.summary : summary;
      const settledAt = latest.status === "aborted" && latest.settledAt !== undefined ? latest.settledAt : Date.now();
      await store.updateStatus(childConversationId, {
        status: effectiveStatus,
        escalation: undefined,
        summary: effectiveSummary,
        settledAt,
        ...(usage !== undefined ? { usage } : {}),
      });
    });

    this.releaseParentFsForChild(childConversationId);
    this.forgetRole(childConversationId);

    this.publishProgress(link.parentConversationId, {
      callId: link.parentCallId,
      childConversationId,
      agentName: link.agentName,
      phase: effectiveStatus,
      text: effectiveSummary,
    });

    if (!this.wakeWaiters(childConversationId)) {
      await this.notifyParentSafe(link.parentConversationId, childConversationId);
    }
  }

  /** 崩溃恢复或接管补中断标记后，若该会话是活跃子会话则收口为 `aborted` 并唤醒父会话防死等。 */
  async onChildOrphanRecovered(childConversationId: string, reason: string): Promise<void> {
    const store = this.opts.persistence.subagents;
    if (store === undefined) {return;}
    const link = await store.get(childConversationId);
    if (link === undefined || !isActiveSubagentStatus(link.status)) {return;}

    let usage: Usage | undefined;
    try {
      const entries = await this.opts.persistence.ledger.read(childConversationId);
      usage = aggregateChildUsage(foldMessagesById(entries));
    } catch (error) {
      this.opts.logger.warn(LOG_SCOPE, "failed to aggregate usage while recovering orphaned subagent", {
        childConversationId,
        error: describeError(error),
      });
    }

    await store.updateStatus(childConversationId, {
      status: "aborted",
      escalation: undefined,
      summary: reason,
      settledAt: Date.now(),
      ...(usage !== undefined ? { usage } : {}),
    });
    this.releaseParentFsForChild(childConversationId);
    this.forgetRole(childConversationId);

    this.publishProgress(link.parentConversationId, {
      callId: link.parentCallId,
      childConversationId,
      agentName: link.agentName,
      phase: "aborted",
      text: reason,
    });
    if (!this.wakeWaiters(childConversationId)) {
      await this.notifyParentSafe(link.parentConversationId, childConversationId);
    }
  }

  /** 递归停止指定父会话下全部活跃子会话，返回被处理的一级子会话数。 */
  async stopChildren(parentConversationId: string, reason: string): Promise<number> {
    const store = this.opts.persistence.subagents;
    if (store === undefined) {return 0;}
    const active = await store.listActiveByParent(parentConversationId);
    for (const child of active) {
      await this.stopSingleChild(child, reason);
    }
    return active.length;
  }

  /** 停止单个子会话并收口其 `SubagentLink` 状态（防重入递归）。 */
  async stopSingleChild(link: SubagentLink, reason: string): Promise<void> {
    const childId = link.childConversationId;
    if (this.inFlightStops.has(childId)) {return;}
    this.inFlightStops.add(childId);
    try {
      try {
        await this.opts.getDispatcher().stopChild(childId, reason);
      } catch (error) {
        this.opts.logger.warn(LOG_SCOPE, "dispatcher.stopChild failed while stopping subagent", {
          childConversationId: childId,
          error: describeError(error),
        });
      }
      const store = this.opts.persistence.subagents;
      if (store !== undefined) {
        const latest = await store.get(childId);
        if (latest !== undefined && isActiveSubagentStatus(latest.status)) {
          await store.updateStatus(childId, {
            status: "aborted",
            escalation: undefined,
            summary: reason,
            settledAt: Date.now(),
          });
        }
      }
      this.releaseParentFsForChild(childId);
      this.forgetRole(childId);
      this.publishProgress(link.parentConversationId, {
        callId: link.parentCallId,
        childConversationId: childId,
        agentName: link.agentName,
        phase: "aborted",
        text: reason,
      });
      this.wakeWaiters(childId);
    } finally {
      this.inFlightStops.delete(childId);
    }
  }

  /** 供 Durable Object / Vercel 等外部宿主在子会话完工后回调唤醒父会话。 */
  async onExternalSettled(parentConversationId: string, childConversationId: string): Promise<void> {
    const store = this.opts.persistence.subagents;
    const link = store === undefined ? undefined : await store.get(childConversationId);
    if (link !== undefined) {
      const phase: SubagentPhase | undefined =
        link.status === "completed" || link.status === "failed" || link.status === "aborted" || link.status === "awaiting-parent"
          ? link.status
          : undefined;
      if (phase !== undefined) {
        this.publishProgress(parentConversationId, {
          callId: link.parentCallId,
          childConversationId,
          agentName: link.agentName,
          phase,
          text: link.summary ?? link.escalation?.question ?? defaultSummaryForStatus(link.status, link.agentName),
        });
      }
    }
    if (!this.wakeWaiters(childConversationId)) {
      await this.opts.advanceParent(parentConversationId);
    }
  }
}
