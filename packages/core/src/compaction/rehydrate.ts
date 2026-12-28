/**
 * 确定性上下文水合：在摘要生成后由代码补回当前计划、已加载技能与近期接触文件。
 *
 * `"content"` 模式下重读成功会同步刷新 `readState`，确保模型随后直接 `edit-file`
 * 不被 read-before-write 防线拒单。设计见 docs/logic/engine/tech/compaction.md §5.4。
 */
import { getToolName, isToolUIPart } from "ai";
import type { RunkoUIMessage } from "../state.js";
import type { PlanItem, PlanStore } from "../tools/builtin/update-plan.js";
import { estimateTextTokens } from "./tokens.js";
import type { CompactionRehydrateConfig, RehydrateSurface } from "./types.js";

const DEFAULT_MAX_RECENT_FILES = 5;
const DEFAULT_MAX_REHYDRATE_FILE_TOKENS = 16_000;
const MAX_SINGLE_FILE_TOKENS = 4_000;
const MAX_REHYDRATED_SUBAGENTS = 20;

const FILE_TOUCH_TOOLS = new Set(["read-file", "edit-file", "write-file"]);
const BINARY_MIME_TYPES = new Set([
  "application/pdf",
  "application/zip",
  "application/gzip",
  "application/x-tar",
  "application/wasm",
  "application/vnd.android.package-archive",
]);
const BINARY_MIME_PREFIXES = ["image/", "audio/", "video/"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrorToolOutput(output: unknown): boolean {
  return isRecord(output) && output.isError === true;
}

function extractStringField(input: unknown, field: string): string | undefined {
  if (!isRecord(input)) {
    return undefined;
  }
  const value = input[field];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isLikelyBinaryMime(mimeType: string | undefined): boolean {
  if (mimeType === undefined) {
    return false;
  }
  if (BINARY_MIME_TYPES.has(mimeType)) {
    return true;
  }
  return BINARY_MIME_PREFIXES.some((prefix) => mimeType.startsWith(prefix));
}

function findLatestPlanFromMessages(messages: readonly RunkoUIMessage[]): PlanItem[] {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg === undefined) {
      continue;
    }
    for (let j = msg.parts.length - 1; j >= 0; j -= 1) {
      const part = msg.parts[j];
      if (part?.type === "data-plan-update") {
        return part.data.items;
      }
    }
  }
  return [];
}

function collectLoadedSkills(messages: readonly RunkoUIMessage[]): string[] {
  const seen = new Set<string>();
  const skills: string[] = [];
  for (const message of messages) {
    for (const part of message.parts) {
      if (!isToolUIPart(part) || getToolName(part) !== "load-skill") {
        continue;
      }
      if (part.state !== "output-available" || isErrorToolOutput(part.output)) {
        continue;
      }
      const name = extractStringField(part.input, "name");
      if (name !== undefined && !seen.has(name)) {
        seen.add(name);
        skills.push(name);
      }
    }
  }
  return skills;
}

/** 按最近访问时间倒序收集被覆盖跨度内成功读/改/写过的文件路径（去重）。 */
function collectRecentFiles(messages: readonly RunkoUIMessage[], maxCount: number): string[] {
  if (maxCount <= 0) {
    return [];
  }
  const seen = new Set<string>();
  const recent: string[] = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message === undefined) {
      continue;
    }
    for (let j = message.parts.length - 1; j >= 0; j -= 1) {
      const part = message.parts[j];
      if (part === undefined || !isToolUIPart(part)) {
        continue;
      }
      const toolName = getToolName(part);
      if (!FILE_TOUCH_TOOLS.has(toolName)) {
        continue;
      }
      if (part.state !== "output-available" || isErrorToolOutput(part.output)) {
        continue;
      }
      const filePath = extractStringField(part.input, "path");
      if (filePath === undefined || seen.has(filePath)) {
        continue;
      }
      seen.add(filePath);
      recent.push(filePath);
      if (recent.length >= maxCount) {
        return recent;
      }
    }
  }
  return recent;
}

/** 按 token 预算截断文本，保持字符边界安全。 */
function truncateToTokenBudget(text: string, budgetTokens: number): { text: string; truncated: boolean } {
  if (budgetTokens <= 0) {
    return { text: "", truncated: true };
  }
  if (estimateTextTokens(text) <= budgetTokens) {
    return { text, truncated: false };
  }
  let used = 0;
  let endIndex = 0;
  while (endIndex < text.length) {
    const code = text.codePointAt(endIndex);
    if (code === undefined) {
      break;
    }
    const step = code > 0xffff ? 2 : 1;
    const delta = code <= 0x7f ? 1 / 3.5 : 1 / 1.5;
    if (used + delta > budgetTokens) {
      break;
    }
    used += delta;
    endIndex += step;
  }
  return { text: `${text.slice(0, endIndex)}\n[truncated]`, truncated: true };
}

function messagesUpToCut(
  allMessages: readonly RunkoUIMessage[],
  summarizedMessages: readonly RunkoUIMessage[],
  upToMessageId: string,
): readonly RunkoUIMessage[] {
  const cutIndex = allMessages.findIndex((msg) => msg.id === upToMessageId);
  if (cutIndex === -1) {
    return summarizedMessages;
  }
  return allMessages.slice(0, cutIndex + 1).filter((msg) => msg.metadata?.compaction === undefined);
}

export interface BuildRehydrationInput {
  summarizedMessages: readonly RunkoUIMessage[];
  allMessages: readonly RunkoUIMessage[];
  upToMessageId: string;
  planStore?: PlanStore;
  surface?: RehydrateSurface;
  config?: CompactionRehydrateConfig;
  signal?: AbortSignal;
}

const textDecoder = new TextDecoder();

/** 构建确定性水合文本段（无内容时返回空串）。 */
export async function buildRehydrationBlock(input: BuildRehydrationInput): Promise<string> {
  const config = input.config;
  const includePlan = config?.plan ?? true;
  const includeSkills = config?.skills ?? true;
  const fileMode = config?.recentFiles ?? "paths";
  const maxRecentFiles = config?.maxRecentFiles ?? DEFAULT_MAX_RECENT_FILES;
  const maxFileTokens = config?.maxRehydrateFileTokens ?? DEFAULT_MAX_REHYDRATE_FILE_TOKENS;

  const spanMessages = messagesUpToCut(input.allMessages, input.summarizedMessages, input.upToMessageId);
  const sections: string[] = [];

  if (includePlan) {
    const storeItems = input.planStore?.getItems() ?? [];
    const items = storeItems.length > 0 ? storeItems : findLatestPlanFromMessages(input.allMessages);
    if (items.length > 0) {
      const lines = items.map((item) => `- [${item.completed ? "x" : " "}] ${item.text}`);
      sections.push(`[Active Plan]\n${lines.join("\n")}`);
    }
  }

  if (includeSkills) {
    const skills = collectLoadedSkills(spanMessages);
    if (skills.length > 0) {
      const lines = skills.map((name) => `- ${name}`);
      sections.push(
        `[Loaded Skills]\n${lines.join("\n")}\nCall load-skill again if you need the full instructions for any of these skills.`,
      );
    }
  }

  if (fileMode !== false) {
    const recentFiles = collectRecentFiles(spanMessages, maxRecentFiles);
    if (recentFiles.length > 0) {
      if (fileMode === "paths" || input.surface === undefined) {
        const lines = recentFiles.map((filePath) => `- ${filePath}`);
        sections.push(
          `[Recently Touched Files]\n${lines.join("\n")}\nFiles remain in the workspace; call read-file to inspect current contents before editing.`,
        );
      } else {
        const { fs, readState } = input.surface;
        let remainingTokens = maxFileTokens;
        const pathOnly: string[] = [];
        const injected: string[] = [];

        for (const filePath of recentFiles) {
          if (input.signal?.aborted === true) {
            break;
          }
          if (remainingTokens <= 0) {
            pathOnly.push(filePath);
            continue;
          }
          try {
            const stat = await fs.stat(filePath);
            if (stat.type !== "file" || isLikelyBinaryMime(stat.mimeType)) {
              pathOnly.push(filePath);
              continue;
            }
            const bytes = await fs.readFile(filePath);
            if (bytes.includes(0)) {
              pathOnly.push(filePath);
              continue;
            }
            const rawText = textDecoder.decode(bytes);
            const perFileBudget = Math.min(MAX_SINGLE_FILE_TOKENS, remainingTokens);
            const sliced = truncateToTokenBudget(rawText, perFileBudget);
            const cost = estimateTextTokens(sliced.text);
            remainingTokens = Math.max(0, remainingTokens - cost);
            if (stat.mtime !== undefined) {
              readState?.set(filePath, stat.mtime);
            }
            injected.push(`### ${filePath}\n\`\`\`\n${sliced.text}\n\`\`\``);
          } catch {
            pathOnly.push(filePath);
          }
        }

        const blocks: string[] = ["[Recently Touched Files]"];
        if (injected.length > 0) {
          blocks.push(injected.join("\n\n"));
        }
        if (pathOnly.length > 0) {
          blocks.push(
            `Path references (read-file before editing):\n${pathOnly.map((filePath) => `- ${filePath}`).join("\n")}`,
          );
        }
        sections.push(blocks.join("\n\n"));
      }
    }
  }

  if (input.surface?.listActiveSubagents !== undefined && input.signal?.aborted !== true) {
    try {
      const subagents = await input.surface.listActiveSubagents();
      const capped = subagents.slice(0, MAX_REHYDRATED_SUBAGENTS);
      if (capped.length > 0) {
        const lines = capped.map((item) => `- ${item.agentId} (${item.agentName}): ${item.status}`);
        sections.push(
          `[Active subagents]\n${lines.join("\n")}\nUse wait-agent to wait for running subagents or message-agent to follow up with an existing agentId.`,
        );
      }
    } catch {
      // 子代理清单读取失败不阻塞压缩检查点提交。
    }
  }

  return sections.join("\n\n");
}
