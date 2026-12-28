/**
 * Fork 摘要生成、上下文超限识别、PTL 裁旧重试与检查点消息组装。
 *
 * 设计见 docs/logic/engine/tech/compaction.md §5 与 §6.1。
 */
import { randomUUID } from "node:crypto";
import { APICallError, convertToModelMessages, streamText } from "ai";
import type { LanguageModel } from "ai";
import { convertTools } from "../model/convert.js";
import type { CompactionMetadata, RunkoUIMessage } from "../state.js";
import type { PlanStore } from "../tools/builtin/update-plan.js";
import type { Tool } from "../types.js";
import { selectCutPoint } from "./cut-point.js";
import { normalizeModelMessages } from "./projection.js";
import { buildRehydrationBlock } from "./rehydrate.js";
import { estimateMessagesTokens, estimateSystemAndToolsTokens } from "./tokens.js";
import type {
  CompactionConfig,
  CompactionResult,
  CompactionStrategyInput,
  CompactionStrategyOutput,
  CompactionTrigger,
  RehydrateSurface,
} from "./types.js";

/** 摘要正文前置框定导语，防止模型把 `role: "user"` 的摘要消息误判为真实用户发言。 */
export const COMPACTION_FRAMING_PREFIX =
  "以下是系统自动生成的早期对话上下文摘要，非用户最新发言。请基于以下摘要与后续保留消息继续完成任务：";

export const DEFAULT_COMPACTION_PROMPT = [
  "Summarize the earlier conversation so work can continue seamlessly without repeating mistakes.",
  "Use these exact six sections and keep file paths, symbols, commands, and verification outcomes verbatim:",
  "",
  "1. Primary Request and User Constraints",
  "2. Completed Work & File References",
  "3. Key Decisions & Rationale",
  "4. Errors, Fixes & Abandoned Approaches",
  "5. Current Working State",
  "6. Next Steps",
  "",
  "Do not call any tools. Be concise and factual.",
].join("\n");

const DEFAULT_SUMMARY_MAX_OUTPUT_TOKENS = 8_192;
const MAX_PTL_RETRIES = 3;

const OVERFLOW_PATTERNS = [
  /context_length_exceeded/i,
  /prompt is too long/i,
  /maximum context length/i,
  /too many tokens/i,
  /token limit/i,
  /context window/i,
  /request entity too large/i,
  /exceeds the maximum/i,
  /\b413\b/,
];

const TOOL_CHOICE_INCOMPAT_PATTERNS = [
  /tool_choice/i,
  /tool choice/i,
  /does not support.*tool/i,
  /unsupported.*choice/i,
];

function errorTextOf(error: unknown): string {
  if (APICallError.isInstance(error)) {
    return `${error.message} ${error.responseBody ?? ""}`;
  }
  return error instanceof Error ? error.message : String(error);
}

/** 判断异常是否来自模型服务商的上下文超限（413 / 400 超限文案）。 */
export function isContextOverflowError(error: unknown): boolean {
  if (APICallError.isInstance(error)) {
    if (error.statusCode === 413) {
      return true;
    }
    if (error.statusCode === 400 || error.statusCode === 422 || error.statusCode === undefined) {
      const text = errorTextOf(error);
      return OVERFLOW_PATTERNS.some((pattern) => pattern.test(text));
    }
    return false;
  }
  const text = errorTextOf(error);
  return OVERFLOW_PATTERNS.some((pattern) => pattern.test(text));
}

function isToolChoiceIncompatibleError(error: unknown): boolean {
  if (APICallError.isInstance(error) && error.statusCode !== undefined && error.statusCode !== 400 && error.statusCode !== 422) {
    return false;
  }
  const text = errorTextOf(error);
  return TOOL_CHOICE_INCOMPAT_PATTERNS.some((pattern) => pattern.test(text));
}

function buildSummaryInstruction(prompt: string | undefined, instructions: string | undefined): string {
  const base = prompt ?? DEFAULT_COMPACTION_PROMPT;
  if (instructions === undefined || instructions.trim().length === 0) {
    return base;
  }
  return `${base}\n\nAdditional User Compaction Instructions:\n${instructions.trim()}`;
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * 默认 Fork 摘要策略：复用主轮 model / system / tools（`toolChoice: "none"` 保缓存），
 * 支持不支持 `toolChoice: "none"` 的端点降级与 PTL 裁旧重试（至多 3 次）。
 */
export async function runDefaultCompactionStrategy(
  input: CompactionStrategyInput,
): Promise<CompactionStrategyOutput> {
  const instructionText = buildSummaryInstruction(input.prompt, input.instructions);
  const maxOutputTokens = Math.min(
    input.maxOutputTokens ?? DEFAULT_SUMMARY_MAX_OUTPUT_TOKENS,
    DEFAULT_SUMMARY_MAX_OUTPUT_TOKENS,
  );
  const hasTools = Object.keys(input.tools).length > 0;
  let toolsDropped = false;
  let ptlRetries = 0;
  let workingMessages: RunkoUIMessage[] = [...input.messages];

  for (;;) {
    if (isAborted(input.signal)) {
      throw new Error("Compaction aborted before summary generation completed.");
    }

    const prefixMessages = normalizeModelMessages(await convertToModelMessages(workingMessages));
    const requestMessages = normalizeModelMessages([
      ...prefixMessages,
      { role: "user", content: instructionText },
    ]);

    try {
      const result = streamText({
        model: input.model,
        instructions: input.system,
        messages: requestMessages,
        ...(hasTools && !toolsDropped
          ? { tools: convertTools(input.tools), toolChoice: "none" as const }
          : {}),
        maxOutputTokens,
        abortSignal: input.signal,
      });

      let summary = "";
      for await (const part of result.stream) {
        if (part.type === "error") {
          throw part.error;
        }
        if (part.type === "text-delta") {
          summary += part.text;
        }
      }
      if (isAborted(input.signal)) {
        throw new Error("Compaction aborted during summary generation.");
      }
      const trimmed = summary.trim();
      if (trimmed.length === 0) {
        // 部分 OpenAI 兼容推理模型附带 tools 时会忽略 `toolChoice: "none"` 并输出空文本，
        // 降级去掉 tools 重试一次（与 `isToolChoiceIncompatibleError` 路径一致）。
        if (hasTools && !toolsDropped) {
          toolsDropped = true;
          continue;
        }
        throw new Error("Compaction summary model returned empty text.");
      }
      return { summary: trimmed };
    } catch (error) {
      if (isAborted(input.signal)) {
        throw error;
      }
      if (hasTools && !toolsDropped && !isContextOverflowError(error) && isToolChoiceIncompatibleError(error)) {
        toolsDropped = true;
        continue;
      }
      if (isContextOverflowError(error) && ptlRetries < MAX_PTL_RETRIES && workingMessages.length > 1) {
        const dropCount = Math.min(
          workingMessages.length - 1,
          Math.max(1, Math.ceil(workingMessages.length * 0.25)),
        );
        workingMessages = workingMessages.slice(dropCount);
        ptlRetries += 1;
        continue;
      }
      throw error;
    }
  }
}

export interface ExecuteCompactionInput {
  activeMessages: readonly RunkoUIMessage[];
  allMessages: readonly RunkoUIMessage[];
  model: LanguageModel;
  system: string | undefined;
  tools: Record<string, Tool>;
  config?: CompactionConfig;
  trigger: CompactionTrigger;
  instructions?: string;
  effectiveWindow?: number;
  maxOutputTokens?: number;
  pinnedTailIds?: ReadonlySet<string>;
  planStore?: PlanStore;
  surface?: RehydrateSurface;
  signal?: AbortSignal;
  /** 可选：调用方已知的当前活跃水位（缺省现算 `overhead + messages`）。 */
  tokensBefore?: number;
  overheadTokens?: number;
}

/**
 * 执行一次完整的压缩流程：选切点 → Fork 摘要 → 确定性水合 → 组装标准 `RunkoUIMessage` 检查点。
 * 不改动 `activeMessages` 或 `allMessages`，由调用方决定是否 append 到账本。
 */
export async function executeCompaction(input: ExecuteCompactionInput): Promise<CompactionResult> {
  const startedAt = Date.now();
  const overheadTokens = input.overheadTokens ?? estimateSystemAndToolsTokens(input.system, input.tools);
  const tokensBefore = input.tokensBefore ?? overheadTokens + estimateMessagesTokens(input.activeMessages);

  const cut = selectCutPoint({
    activeMessages: input.activeMessages,
    keepRecentTokens: input.config?.keepRecentTokens,
    effectiveWindow: input.effectiveWindow,
    overheadTokens,
    trigger: input.trigger,
    pinnedTailIds: input.pinnedTailIds,
  });

  if (cut === undefined) {
    return {
      compacted: false,
      tokensBefore,
      tokensAfter: tokensBefore,
      summarizedMessageCount: 0,
      durationMs: Date.now() - startedAt,
    };
  }

  const strategyInput: CompactionStrategyInput = {
    model: input.config?.model ?? input.model,
    system: input.system,
    messages: cut.toSummarize,
    tools: input.tools,
    trigger: input.trigger,
    ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
    ...(input.config?.prompt !== undefined ? { prompt: input.config.prompt } : {}),
    ...(input.maxOutputTokens !== undefined ? { maxOutputTokens: input.maxOutputTokens } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
  };

  const output =
    input.config?.strategy !== undefined
      ? await input.config.strategy.compact(strategyInput)
      : await runDefaultCompactionStrategy(strategyInput);

  if (input.signal?.aborted === true) {
    throw new Error("Compaction aborted before checkpoint assembly.");
  }

  const rehydration = await buildRehydrationBlock({
    summarizedMessages: cut.toSummarize,
    allMessages: input.allMessages,
    upToMessageId: cut.upToMessageId,
    planStore: input.planStore,
    surface: input.surface,
    config: input.config?.rehydrate,
    signal: input.signal,
  });

  if (isAborted(input.signal)) {
    throw new Error("Compaction aborted during context rehydration.");
  }

  const fullText =
    rehydration.length > 0
      ? `${COMPACTION_FRAMING_PREFIX}\n\n${output.summary}\n\n${rehydration}`
      : `${COMPACTION_FRAMING_PREFIX}\n\n${output.summary}`;

  const durationMs = Date.now() - startedAt;
  const baseMetadata: CompactionMetadata = {
    upToMessageId: cut.upToMessageId,
    trigger: input.trigger,
    ...(input.instructions !== undefined && input.instructions.trim().length > 0
      ? { instructions: input.instructions.trim() }
      : {}),
    summarizedMessageCount: cut.summarizedMessageCount,
    tokensBefore,
    tokensAfter: 0,
    durationMs,
    ...(output.providerState !== undefined ? { providerState: output.providerState } : {}),
  };

  const entry: RunkoUIMessage = {
    id: randomUUID(),
    role: "user",
    parts: [{ type: "text", text: fullText }],
    metadata: { compaction: baseMetadata },
  };

  const tokensAfter = overheadTokens + estimateMessagesTokens([entry, ...cut.keptTail]);
  const finalizedMetadata: CompactionMetadata = { ...baseMetadata, tokensAfter };
  const finalizedEntry: RunkoUIMessage = { ...entry, metadata: { compaction: finalizedMetadata } };

  return {
    compacted: true,
    entry: finalizedEntry,
    tokensBefore,
    tokensAfter,
    summarizedMessageCount: cut.summarizedMessageCount,
    durationMs,
  };
}
