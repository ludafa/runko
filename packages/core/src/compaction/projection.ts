/**
 * 模型上下文投影推导与相邻 user 角色规整。
 *
 * 账本本身严格 append-only：本文件只产出只读投影与新的 ModelMessage 数组，
 * 从不修改传入的账本数组或消息对象。设计见 docs/logic/engine/tech/compaction.md §3。
 */
import type { FilePart, ImagePart, ModelMessage, TextPart, UserContent } from "ai";
import type { RunkoUIMessage } from "../state.js";

/**
 * 从全量账本推导出发给模型的活跃消息视图：
 * - 没有 compaction 检查点时返回浅拷贝 `[...ledger]`；
 * - 有多个检查点时只认最后一个 `cp`（链式压缩），按其 `upToMessageId` 排除切点（含）之前历史，
 *   保留切点之后且自身不是 compaction 检查点的消息。
 */
export function deriveActiveMessages(ledger: readonly RunkoUIMessage[]): RunkoUIMessage[] {
  let lastCpIndex = -1;
  for (let i = ledger.length - 1; i >= 0; i -= 1) {
    if (ledger[i]?.metadata?.compaction !== undefined) {
      lastCpIndex = i;
      break;
    }
  }
  if (lastCpIndex === -1) {
    return [...ledger];
  }

  const cp = ledger[lastCpIndex];
  const compaction = cp?.metadata?.compaction;
  if (cp === undefined || compaction === undefined) {
    return [...ledger];
  }

  const cutIndex = ledger.findIndex((msg) => msg.id === compaction.upToMessageId);
  const tailStart = cutIndex === -1 ? lastCpIndex + 1 : cutIndex + 1;
  const tail = ledger.slice(tailStart).filter((msg) => msg.metadata?.compaction === undefined);
  return [cp, ...tail];
}

function toUserParts(content: UserContent): Array<TextPart | ImagePart | FilePart> {
  if (typeof content === "string") {
    return [{ type: "text", text: content }];
  }
  return [...content];
}

/**
 * 合并连续相邻的 `role: "user"` 消息为单条 `user` 消息，避免严格要求角色交替的模型服务商报 400。
 * 不修改原始数组与消息对象；图片/文件等非文本部件按原顺序保留。
 */
export function normalizeModelMessages(messages: readonly ModelMessage[]): ModelMessage[] {
  const normalized: ModelMessage[] = [];
  for (const message of messages) {
    const prev = normalized[normalized.length - 1];
    if (message.role === "user" && prev !== undefined && prev.role === "user") {
      const mergedParts = [...toUserParts(prev.content), ...toUserParts(message.content)];
      const providerOptions = prev.providerOptions ?? message.providerOptions;
      normalized[normalized.length - 1] = {
        role: "user",
        content: mergedParts,
        ...(providerOptions !== undefined ? { providerOptions } : {}),
      };
      continue;
    }
    normalized.push(message);
  }
  return normalized;
}
