/**
 * 切点与保留尾巴选择：按 token 预算从末尾倒序保留近期消息，保护本步刚注入的插话。
 *
 * 设计见 docs/logic/engine/tech/compaction.md §5.3。
 */
import type { RunkoUIMessage } from "../state.js";
import { estimateMessageTokens } from "./tokens.js";
import type { CompactionTrigger } from "./types.js";

export const DEFAULT_KEEP_RECENT_TOKENS = 16_000;

export interface SelectCutPointInput {
  activeMessages: readonly RunkoUIMessage[];
  keepRecentTokens?: number;
  effectiveWindow?: number;
  overheadTokens?: number;
  trigger: CompactionTrigger;
  /** 本步刚注入的插话消息 id，无论预算多少都强制留在保留尾巴中。 */
  pinnedTailIds?: ReadonlySet<string>;
}

export interface CutPointSelection {
  /** 要被摘要覆盖的前缀消息（可能包含上一条旧检查点，用于链式压缩输入）。 */
  toSummarize: RunkoUIMessage[];
  /** 按原文留在模型上下文中的近期消息尾巴。 */
  keptTail: RunkoUIMessage[];
  /** `toSummarize` 中最后一条非检查点消息的 id。 */
  upToMessageId: string;
  /** 被替代的非检查点消息条数（恒 ≥ 1）。 */
  summarizedMessageCount: number;
}

function hasNonCompactionMessage(messages: readonly RunkoUIMessage[]): boolean {
  return messages.some((msg) => msg.metadata?.compaction === undefined);
}

function lastNonCompactionId(messages: readonly RunkoUIMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg !== undefined && msg.metadata?.compaction === undefined) {
      return msg.id;
    }
  }
  return undefined;
}

/**
 * 选出压缩切点。若没有可被压缩的非检查点消息，返回 `undefined`。
 */
export function selectCutPoint(input: SelectCutPointInput): CutPointSelection | undefined {
  const { activeMessages, trigger, pinnedTailIds } = input;
  if (!hasNonCompactionMessage(activeMessages)) {
    return undefined;
  }

  let budget = trigger === "overflow" ? 0 : Math.max(0, input.keepRecentTokens ?? DEFAULT_KEEP_RECENT_TOKENS);
  if (trigger !== "overflow" && input.effectiveWindow !== undefined) {
    const maxTail = Math.max(0, Math.floor(input.effectiveWindow * 0.5) - (input.overheadTokens ?? 0));
    budget = Math.min(budget, maxTail);
  }

  let splitIndex = activeMessages.length;
  let tailTokens = 0;

  for (let i = activeMessages.length - 1; i >= 0; i -= 1) {
    const msg = activeMessages[i];
    if (msg === undefined || msg.metadata?.compaction !== undefined) {
      break;
    }
    const cost = estimateMessageTokens(msg);
    if (pinnedTailIds?.has(msg.id) === true) {
      tailTokens += cost;
      splitIndex = i;
      continue;
    }
    if (tailTokens + cost <= budget) {
      tailTokens += cost;
      splitIndex = i;
      continue;
    }
    break;
  }

  let toSummarize = activeMessages.slice(0, splitIndex);
  // 手动压缩或溢出兜底时，若默认尾巴预算吃光了全部消息，从尾巴最老端释放非钉住消息以保证可压。
  if (!hasNonCompactionMessage(toSummarize) && (trigger === "manual" || trigger === "overflow")) {
    while (splitIndex < activeMessages.length) {
      const candidate = activeMessages[splitIndex];
      if (candidate === undefined || pinnedTailIds?.has(candidate.id) === true) {
        break;
      }
      splitIndex += 1;
      toSummarize = activeMessages.slice(0, splitIndex);
      if (hasNonCompactionMessage(toSummarize)) {
        break;
      }
    }
  }

  const upToMessageId = lastNonCompactionId(toSummarize);
  if (upToMessageId === undefined) {
    return undefined;
  }

  const summarizedMessageCount = toSummarize.filter((msg) => msg.metadata?.compaction === undefined).length;
  if (summarizedMessageCount === 0) {
    return undefined;
  }

  return {
    toSummarize,
    keptTail: activeMessages.slice(splitIndex),
    upToMessageId,
    summarizedMessageCount,
  };
}
