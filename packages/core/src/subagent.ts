/**
 * 轻档子代理声明与同步 `spawn-agent` 工具（docs/logic/orchestration/tech/subagent.md §3）。
 *
 * 这里只做轻档所需的纯声明、静态 `<available_subagents>` 段与进程内隔离子 `Session`
 * 工具；完整档独立子会话与五件套由 `@runko/agent` 接管（`SessionOptions.disableBuiltInSubagentTool`）。
 */
import { randomUUID } from "node:crypto";
import type { LanguageModel } from "ai";
import { z } from "zod";
import type { AgentDefinition, BuiltinToolName } from "./agent.js";
import type { Usage } from "./events.js";
import { createSession } from "./session.js";
import type { Session, SessionOptions } from "./session.js";
import type { Skill } from "./skill.js";
import type { RunkoMessageMetadata, RunkoUIMessage, SubagentProgressData, SubagentRefData, SubagentRefStatus } from "./state.js";
import { defineTool } from "./tool.js";
import type { JsonValue, RunkoFS, Tool, ToolReturn } from "./types.js";

export type SubagentWorkspaceMode = "inherit" | "overlay" | "isolated";
export type SubagentHitlPolicy = "bubble" | "auto-deny" | "escalate";

export interface SubagentLimits {
  /** 最大嵌套深度，根会话为 0；默认 1（禁子生孙）。 */
  maxDepth?: number;
  /** 整棵会话树（按 `rootConversationId`）最大并发活跃子代理数；默认 4。 */
  maxConcurrent?: number;
}

export const DEFAULT_SUBAGENT_MAX_DEPTH = 1;
export const DEFAULT_SUBAGENT_MAX_CONCURRENT = 4;
export const DEFAULT_SUBAGENT_MAX_TURNS = 20;

const ALL_BUILTIN_TOOL_NAMES: readonly BuiltinToolName[] = [
  "read-file",
  "write-file",
  "edit-file",
  "delete-file",
  "move-file",
  "list-dir",
  "glob",
  "grep",
  "update-plan",
];

/** 子代理角色纯声明配置，无运行状态。 */
export interface SubagentDefinition {
  name: string;
  description: string;
  instructions?: string;
  model?: LanguageModel;
  builtinTools?: BuiltinToolName[] | false;
  tools?: Record<string, Tool>;
  disallowedTools?: string[];
  skills?: Skill[];
  workspaceMode?: SubagentWorkspaceMode;
  forkContext?: boolean;
  hitl?: SubagentHitlPolicy;
  /** `maxDepth > 1` 时，仅显式为 `true` 的角色才注入子代理工具。 */
  canSpawnAgents?: boolean;
  maxTurnsPerRun?: number;
  maxContextTokens?: number;
  /** 单次运行预算上限（毫秒）；不套用普通工具默认超时。 */
  timeoutMs?: number;
}

/** 恒等函数：价值在类型推导，不做运行时校验或拷贝。 */
export function defineSubagent(def: SubagentDefinition): SubagentDefinition {
  return def;
}

/**
 * 按角色 `name` 升序稳定排序生成静态 `<available_subagents>` 段（每条仅含 `name` + `description`），
 * 确保前缀缓存逐字节稳定。为空时返回 `undefined`。
 */
export function buildAvailableSubagentsBlock(subagents: readonly SubagentDefinition[]): string | undefined {
  if (subagents.length === 0) {return undefined;}
  const sorted = [...subagents].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const lines = sorted.map((subagent) => `${subagent.name}: ${subagent.description}`);
  return `<available_subagents>\n${lines.join("\n")}\n</available_subagents>`;
}

export interface ChildSessionFactoryArgs {
  /** 已按子角色裁剪后的 `AgentDefinition`。 */
  agent: AgentDefinition;
  /** 传给子 `createSession` 的基础选项（不含父会话的 `readState` / `derivedData` / `workspace`）。 */
  options: SessionOptions;
  /** 子代理角色原始定义。 */
  definition: SubagentDefinition;
  /** 父会话当前的文件系统视图。 */
  parentFs: RunkoFS;
  /** 本次调用生效的工作区隔离模式（缺省 `"inherit"`）。 */
  workspaceMode: SubagentWorkspaceMode;
  /** 本次派生的子会话 ID。 */
  childConversationId: string;
}

/** 子会话装配工厂：宿主（如 `@runko/sdk`）据此注入默认文件工具与 `OverlayFS` 隔离层。 */
export type ChildSessionFactory = (args: ChildSessionFactoryArgs) => Session;

export interface SubagentActiveCounter {
  count: number;
  readonly max: number;
}

export interface CreateSyncSpawnAgentToolOptions {
  /** 父会话的 `AgentDefinition`（用于继承缺省模型、工具与护栏）。 */
  parentAgent: AgentDefinition;
  /** 当前父会话可用的子代理角色定义。 */
  subagents: readonly SubagentDefinition[];
  /** 当前父会话的嵌套深度（根会话为 0）。 */
  depth?: number;
  /** 最大嵌套深度（缺省取 `parentAgent.subagentLimits?.maxDepth ?? 1`）。 */
  maxDepth?: number;
  /** 最大并发活跃子代理数（缺省取 `parentAgent.subagentLimits?.maxConcurrent ?? 4`）。 */
  maxConcurrent?: number;
  /** 并发计数器（缺省按 `maxConcurrent` 在工具实例内新建）。 */
  activeCounter?: SubagentActiveCounter;
  /** 根会话 ID（缺省为 `ctx.session.id`）。 */
  rootConversationId?: string;
  /** 自定义子会话工厂（缺省直接调用 core 的 `createSession`）。 */
  createChildSession?: ChildSessionFactory;
  /** 读取不含本步未完成消息的父活跃消息浅拷贝，供 `forkContext: true` 使用。 */
  getParentMessages?: () => RunkoUIMessage[];
  /** 实时 transient 进度回调。 */
  onProgress?: (data: SubagentProgressData) => void;
  /** 持久引用事件回调（启动与终态各触发一次）。 */
  onRef?: (data: SubagentRefData) => void;
}

interface ToolErrorResult {
  isError: true;
  content: string;
  [key: string]: JsonValue;
}

function errorResult(content: string): ToolErrorResult {
  return { isError: true, content };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sumOptional(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined && b === undefined) {return undefined;}
  return (a ?? 0) + (b ?? 0);
}

function mergeUsagePair(a: Usage | undefined, b: Usage | undefined): Usage {
  if (a === undefined && b === undefined) {return {};}
  return {
    inputTokens: sumOptional(a?.inputTokens, b?.inputTokens),
    outputTokens: sumOptional(a?.outputTokens, b?.outputTokens),
    totalTokens: sumOptional(a?.totalTokens, b?.totalTokens),
    cachedInputTokens: sumOptional(a?.cachedInputTokens, b?.cachedInputTokens),
  };
}

function toUsageJson(usage: Usage): { [key: string]: JsonValue } {
  return {
    ...(usage.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens }),
    ...(usage.outputTokens === undefined ? {} : { outputTokens: usage.outputTokens }),
    ...(usage.totalTokens === undefined ? {} : { totalTokens: usage.totalTokens }),
    ...(usage.cachedInputTokens === undefined ? {} : { cachedInputTokens: usage.cachedInputTokens }),
  };
}

function resolveChildBuiltinTools(
  def: SubagentDefinition,
  parentBuiltinTools: BuiltinToolName[] | false | undefined,
  disallowed: ReadonlySet<string>,
): BuiltinToolName[] | false | undefined {
  if (def.builtinTools === false) {return false;}
  if (def.builtinTools !== undefined) {
    return def.builtinTools.filter((name) => !disallowed.has(name));
  }
  if (disallowed.size === 0) {return parentBuiltinTools;}
  if (parentBuiltinTools === false) {return false;}
  const base = parentBuiltinTools ?? ALL_BUILTIN_TOOL_NAMES;
  return base.filter((name) => !disallowed.has(name));
}

function resolveChildTools(
  def: SubagentDefinition,
  parentTools: Record<string, Tool> | undefined,
  disallowed: ReadonlySet<string>,
): Record<string, Tool> | undefined {
  const source = def.tools ?? parentTools;
  if (source === undefined) {return undefined;}
  const filtered: Record<string, Tool> = {};
  for (const [name, tool] of Object.entries(source)) {
    // 子会话能否继续派生由 session.ts 根据 canSpawnAgents 与 depth 决定，不直接继承父的 spawn-agent。
    if (name === "spawn-agent" || disallowed.has(name)) {continue;}
    filtered[name] = tool;
  }
  return filtered;
}

function buildChildAgent(
  parentAgent: AgentDefinition,
  def: SubagentDefinition,
  nextDepth: number,
  maxDepth: number,
): AgentDefinition {
  const disallowed = new Set(def.disallowedTools ?? []);
  const builtinTools = resolveChildBuiltinTools(def, parentAgent.builtinTools, disallowed);
  const tools = resolveChildTools(def, parentAgent.tools, disallowed);
  const skills = disallowed.has("load-skill") ? undefined : (def.skills ?? parentAgent.skills);
  const allowNestedSpawn = def.canSpawnAgents === true && nextDepth < maxDepth;
  const maxContextTokens = def.maxContextTokens ?? parentAgent.maxContextTokens;

  return {
    model: def.model ?? parentAgent.model,
    ...(def.instructions === undefined ? {} : { instructions: def.instructions }),
    ...(builtinTools === undefined ? {} : { builtinTools }),
    ...(tools === undefined ? {} : { tools }),
    ...(skills === undefined ? {} : { skills }),
    maxTurnsPerRun: def.maxTurnsPerRun ?? DEFAULT_SUBAGENT_MAX_TURNS,
    ...(maxContextTokens === undefined ? {} : { maxContextTokens }),
    ...(allowNestedSpawn && parentAgent.subagents !== undefined ? { subagents: parentAgent.subagents } : {}),
    ...(allowNestedSpawn && parentAgent.subagentLimits !== undefined ? { subagentLimits: parentAgent.subagentLimits } : {}),
  };
}

function defaultSummaryForStatus(status: "completed" | "failed" | "aborted", agentName: string): string {
  if (status === "completed") {return `Subagent "${agentName}" finished with no text response.`;}
  if (status === "aborted") {return `Subagent "${agentName}" was aborted before completing.`;}
  return `Subagent "${agentName}" failed before completing.`;
}

function resolveTerminalStatus(
  lastMetadata: RunkoMessageMetadata | undefined,
  parentAborted: boolean,
  timedOut: boolean,
): "completed" | "failed" | "aborted" {
  if (parentAborted || timedOut || lastMetadata?.status === "interrupted") {return "aborted";}
  if (lastMetadata?.status === "completed") {return "completed";}
  return "failed";
}

function emitProgressSafe(
  handler: ((data: SubagentProgressData) => void) | undefined,
  data: SubagentProgressData,
): void {
  try {
    handler?.(data);
  } catch {
    // 观测回调永不影响子代理执行。
  }
}

function emitRefSafe(
  handler: ((data: SubagentRefData) => void) | undefined,
  data: SubagentRefData,
): void {
  try {
    handler?.(data);
  } catch {
    // 观测回调永不影响子代理执行。
  }
}

const spawnAgentInputSchema = z.object({
  agent: z.string().min(1),
  prompt: z.string().min(1),
  forkContext: z.boolean().optional(),
});

const SUBAGENT_PROGRESS_THROTTLE_MS = 100;

/**
 * 轻档同步 `spawn-agent` 工具：内部起完全隔离的子 `Session` 跑完一轮后返回精炼摘要。
 * 标记 `concurrentSafe: true` 与 `managedTimeout: true`，允许同一步并行扇出且不套普通工具超时。
 */
export function createSyncSpawnAgentTool(opts: CreateSyncSpawnAgentToolOptions): Tool {
  const depth = opts.depth ?? 0;
  const maxDepth = opts.maxDepth ?? opts.parentAgent.subagentLimits?.maxDepth ?? DEFAULT_SUBAGENT_MAX_DEPTH;
  const maxConcurrent = opts.maxConcurrent ?? opts.parentAgent.subagentLimits?.maxConcurrent ?? DEFAULT_SUBAGENT_MAX_CONCURRENT;
  const activeCounter: SubagentActiveCounter = opts.activeCounter ?? { count: 0, max: maxConcurrent };
  const subagentIndex = new Map(opts.subagents.map((def) => [def.name, def]));
  const availableNames = [...subagentIndex.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  return defineTool({
    description:
      "Spawn an isolated subagent listed in <available_subagents> to run a focused task and return a concise summary. " +
      "Subagents do not share your working context unless forkContext is set to true. " +
      "Only the final summary is returned to you.",
    inputSchema: spawnAgentInputSchema,
    concurrentSafe: true,
    managedTimeout: true,
    execute: async (input, ctx): Promise<ToolReturn> => {
      if (depth >= maxDepth) {
        return errorResult(
          `Cannot spawn subagent "${input.agent}": nesting depth limit reached (${depth}/${maxDepth}).`,
        );
      }

      const definition = subagentIndex.get(input.agent);
      if (definition === undefined) {
        const listed = availableNames.join(", ") || "(none available)";
        return errorResult(`Unknown subagent "${input.agent}". Available subagents: ${listed}.`);
      }

      if (activeCounter.count >= activeCounter.max) {
        return errorResult(
          `Cannot spawn subagent "${input.agent}": concurrent subagent limit reached (${activeCounter.count}/${activeCounter.max}). ` +
            "Wait for active subagents to finish before spawning more.",
        );
      }

      activeCounter.count += 1;
      const startedAt = Date.now();
      const childConversationId = randomUUID();
      const nextDepth = depth + 1;
      const workspaceMode: SubagentWorkspaceMode = definition.workspaceMode ?? "inherit";
      const rootConversationId = opts.rootConversationId ?? ctx.session.id;
      const useForkContext = input.forkContext ?? definition.forkContext === true;

      const childAgent = buildChildAgent(opts.parentAgent, definition, nextDepth, maxDepth);
      const forkedMessages = useForkContext ? (opts.getParentMessages?.() ?? []) : [];
      const childOptions: SessionOptions = {
        subagentDepth: nextDepth,
        rootConversationId,
        resume: {
          id: childConversationId,
          turn: 0,
          messages: forkedMessages,
          createdAt: startedAt,
        },
        ...(opts.createChildSession === undefined ? {} : { createChildSession: opts.createChildSession }),
      };

      const timeoutController = definition.timeoutMs !== undefined ? new AbortController() : undefined;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      if (timeoutController !== undefined && definition.timeoutMs !== undefined) {
        timeoutTimer = setTimeout(() => {
          timeoutController.abort(
            new Error(`Subagent "${definition.name}" exceeded its timeout budget (${definition.timeoutMs}ms).`),
          );
        }, definition.timeoutMs);
      }
      const childSignal =
        timeoutController === undefined ? ctx.abortSignal : AbortSignal.any([ctx.abortSignal, timeoutController.signal]);

      emitProgressSafe(opts.onProgress, {
        callId: ctx.callId,
        childConversationId,
        agentName: definition.name,
        phase: "started",
        text: `Started subagent "${definition.name}".`,
      });
      emitRefSafe(opts.onRef, {
        callId: ctx.callId,
        childConversationId,
        agentName: definition.name,
        status: "running",
      });

      let lastMetadata: RunkoMessageMetadata | undefined;
      let finalResponse = "";
      let partialText = "";
      let lastRunningEmitAt = 0;

      try {
        const childSession =
          opts.createChildSession !== undefined
            ? opts.createChildSession({
                agent: childAgent,
                options: childOptions,
                definition,
                parentFs: ctx.fs,
                workspaceMode,
                childConversationId,
              })
            : createSession(childAgent, { ...childOptions, fs: ctx.fs });

        const gen = childSession.stream(input.prompt, { signal: childSignal });
        let step = await gen.next();
        while (!step.done) {
          const chunk = step.value;
          if (chunk.type === "message-metadata") {
            lastMetadata = chunk.messageMetadata;
          } else if (chunk.type === "tool-input-available") {
            emitProgressSafe(opts.onProgress, {
              callId: ctx.callId,
              childConversationId,
              agentName: definition.name,
              phase: "running",
              text: `Calling ${chunk.toolName}...`,
            });
          } else if (chunk.type === "text-delta") {
            partialText += chunk.delta;
            const now = Date.now();
            if (now - lastRunningEmitAt >= SUBAGENT_PROGRESS_THROTTLE_MS) {
              lastRunningEmitAt = now;
              emitProgressSafe(opts.onProgress, {
                callId: ctx.callId,
                childConversationId,
                agentName: definition.name,
                phase: "running",
                text: partialText,
              });
            }
          }
          step = await gen.next();
        }
        finalResponse = step.value.finalResponse;
        const durationMs = Date.now() - startedAt;
        const status: SubagentRefStatus = resolveTerminalStatus(
          lastMetadata,
          ctx.abortSignal.aborted,
          timeoutController?.signal.aborted === true,
        );
        const totalUsage = mergeUsagePair(lastMetadata?.usage ?? step.value.usage, lastMetadata?.subagentUsage);
        const summary =
          finalResponse.length > 0
            ? finalResponse
            : (lastMetadata?.error?.message ?? defaultSummaryForStatus(status, definition.name));

        emitRefSafe(opts.onRef, {
          callId: ctx.callId,
          childConversationId,
          agentName: definition.name,
          status,
          durationMs,
          usage: totalUsage,
        });
        emitProgressSafe(opts.onProgress, {
          callId: ctx.callId,
          childConversationId,
          agentName: definition.name,
          phase: status,
          text: summary,
        });

        return {
          agentId: childConversationId,
          agent: definition.name,
          status,
          summary,
          durationMs,
          usage: toUsageJson(totalUsage),
        };
      } catch (error) {
        const durationMs = Date.now() - startedAt;
        const status: "failed" | "aborted" =
          ctx.abortSignal.aborted || timeoutController?.signal.aborted === true ? "aborted" : "failed";
        const totalUsage = mergeUsagePair(lastMetadata?.usage, lastMetadata?.subagentUsage);
        const summary = describeError(error);

        emitRefSafe(opts.onRef, {
          callId: ctx.callId,
          childConversationId,
          agentName: definition.name,
          status,
          durationMs,
          usage: totalUsage,
        });
        emitProgressSafe(opts.onProgress, {
          callId: ctx.callId,
          childConversationId,
          agentName: definition.name,
          phase: status,
          text: summary,
        });

        return {
          agentId: childConversationId,
          agent: definition.name,
          status,
          summary,
          durationMs,
          usage: toUsageJson(totalUsage),
        };
      } finally {
        if (timeoutTimer !== undefined) {clearTimeout(timeoutTimer);}
        activeCounter.count -= 1;
      }
    },
  });
}
