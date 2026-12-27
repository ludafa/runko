/**
 * token 估算、不可缩减开销计算、触发阈值公式与单步真实水位追踪器。
 *
 * 设计见 docs/logic/engine/tech/compaction.md §4。
 */
import { getToolName, isToolUIPart } from "ai";
import { z } from "zod";
import type { RunkoUIMessage } from "../state.js";
import type { Tool } from "../types.js";
import type { CompactionConfig } from "./types.js";

const DEFAULT_TRIGGER_RATIO = 0.8;
const DEFAULT_RESERVED_OUTPUT_TOKENS = 16_384;
const DEFAULT_SAFETY_BUFFER_TOKENS = 16_000;
const IMAGE_PART_TOKENS = 1_500;
const MESSAGE_FRAME_TOKENS = 4;
const FALLBACK_TOOL_SCHEMA_TOKENS = 64;

/** 区分 ASCII（约 3.5 字符/token）与非 ASCII/CJK（约 1.5 字符/token）做保守估算。 */
export function estimateTextTokens(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  let asciiCount = 0;
  let nonAsciiCount = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.codePointAt(i);
    if (code === undefined) {
      continue;
    }
    if (code > 0xffff) {
      i += 1;
    }
    if (code <= 0x7f) {
      asciiCount += 1;
    } else {
      nonAsciiCount += 1;
    }
  }
  return Math.ceil(asciiCount / 3.5 + nonAsciiCount / 1.5);
}

function estimateUnknownTokens(value: unknown): number {
  if (value === undefined) {
    return 0;
  }
  if (typeof value === "string") {
    return estimateTextTokens(value);
  }
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? 0 : estimateTextTokens(serialized);
  } catch {
    return 0;
  }
}

/** 估算单条 `RunkoUIMessage` 进入模型上下文后的体积，跳过不进线协议的 `data-*` 与 `step-start`。 */
export function estimateMessageTokens(message: RunkoUIMessage): number {
  let total = MESSAGE_FRAME_TOKENS;
  for (const part of message.parts) {
    if (part.type === "text" || part.type === "reasoning") {
      total += estimateTextTokens(part.text);
      continue;
    }
    if (part.type === "file") {
      total += IMAGE_PART_TOKENS;
      continue;
    }
    if (isToolUIPart(part)) {
      total += estimateTextTokens(getToolName(part));
      total += estimateUnknownTokens(part.input);
      if (part.state === "output-available") {
        total += estimateUnknownTokens(part.output);
      } else if (part.state === "output-error") {
        total += estimateTextTokens(part.errorText);
      } else if (part.state === "output-denied") {
        total += estimateTextTokens(part.approval.reason ?? "");
      }
    }
  }
  return total;
}

export function estimateMessagesTokens(messages: readonly RunkoUIMessage[]): number {
  let total = 0;
  for (const message of messages) {
    total += estimateMessageTokens(message);
  }
  return total;
}

/** 估算系统提示词与全部工具定义的不可缩减固定开销。 */
export function estimateSystemAndToolsTokens(
  system: string | undefined,
  tools: Record<string, Tool>,
): number {
  let total = estimateTextTokens(system ?? "");
  for (const [name, tool] of Object.entries(tools)) {
    total += estimateTextTokens(name) + estimateTextTokens(tool.description);
    try {
      const schema = z.toJSONSchema(tool.inputSchema);
      total += estimateUnknownTokens(schema);
    } catch {
      total += FALLBACK_TOOL_SCHEMA_TOKENS;
    }
  }
  return total;
}

export interface CompactionThresholds {
  contextWindow: number;
  effectiveWindow: number;
  triggerTokens: number;
}

/**
 * 计算有效窗口与触发阈值；无显式 `contextWindow` 且无 `maxContextTokens` 回落时返回 `undefined`。
 * 同时配置了 `maxContextTokens` 时，强制 `triggerTokens < maxContextTokens`。
 */
export function computeTriggerTokens(
  config: CompactionConfig | undefined,
  opts: { maxContextTokens?: number; maxOutputTokens?: number },
): CompactionThresholds | undefined {
  const contextWindow = config?.contextWindow ?? opts.maxContextTokens;
  if (contextWindow === undefined || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return undefined;
  }
  const reservedOutput = config?.reservedOutputTokens ?? opts.maxOutputTokens ?? DEFAULT_RESERVED_OUTPUT_TOKENS;
  const effectiveWindow = Math.max(1, contextWindow - reservedOutput);
  const triggerRatio = config?.triggerRatio ?? DEFAULT_TRIGGER_RATIO;
  const safetyBuffer = config?.safetyBufferTokens ?? DEFAULT_SAFETY_BUFFER_TOKENS;
  const defaultTrigger = Math.min(
    Math.floor(effectiveWindow * triggerRatio),
    Math.max(1, effectiveWindow - safetyBuffer),
  );
  let triggerTokens = config?.triggerTokens ?? defaultTrigger;
  if (opts.maxContextTokens !== undefined && opts.maxContextTokens > 1) {
    triggerTokens = Math.min(triggerTokens, opts.maxContextTokens - 1);
  }
  triggerTokens = Math.max(1, triggerTokens);
  return { contextWindow, effectiveWindow, triggerTokens };
}

export interface ContextWatermarkTracker {
  /** 估算当前活跃消息视图的总上下文 token 数。 */
  estimate(activeMessages: readonly RunkoUIMessage[]): number;
  /** 记录某步单次模型调用的真实 `inputTokens` 及其对应的调用前活跃消息长度。 */
  recordStep(inputTokens: number, activeLenBeforeStep: number): void;
  /** 压缩写入新检查点后重置锚点，改从新活跃视图重新估算。 */
  reset(): void;
}

/**
 * 基于单步真实 `lastStepInputTokens` + 未计量增量估算的水位追踪器。
 * 避免用累加 `usage.inputTokens` 或把本步新产出的工具输出混进校准分母。
 */
export function createWatermarkTracker(
  initialActiveMessages: readonly RunkoUIMessage[],
  overheadTokens: number,
): ContextWatermarkTracker {
  let lastKnownInputTokens: number | undefined;
  let knownAtLength = 0;

  for (let i = initialActiveMessages.length - 1; i >= 0; i -= 1) {
    const message = initialActiveMessages[i];
    const measured = message?.metadata?.lastStepInputTokens;
    if (message?.role === "assistant" && measured !== undefined && Number.isFinite(measured) && measured >= 0) {
      lastKnownInputTokens = measured;
      knownAtLength = i;
      break;
    }
  }

  return {
    estimate(activeMessages) {
      if (lastKnownInputTokens !== undefined && activeMessages.length >= knownAtLength) {
        const prefixHeuristic = overheadTokens + estimateMessagesTokens(activeMessages.slice(0, knownAtLength));
        // 若真实/模拟的 lastStepInputTokens 远低于前缀估算（如桩模型返回常量小数值），回落到完整估算。
        if (lastKnownInputTokens >= prefixHeuristic * 0.25) {
          return lastKnownInputTokens + estimateMessagesTokens(activeMessages.slice(knownAtLength));
        }
      }
      return overheadTokens + estimateMessagesTokens(activeMessages);
    },
    recordStep(inputTokens, activeLenBeforeStep) {
      if (!Number.isFinite(inputTokens) || inputTokens < 0) {
        return;
      }
      lastKnownInputTokens = inputTokens;
      knownAtLength = Math.max(0, activeLenBeforeStep);
    },
    reset() {
      lastKnownInputTokens = undefined;
      knownAtLength = 0;
    },
  };
}
