/**
 * [演示模型](../../../../docs/terms.md)——没配模型 key 时的替身。不联网、不花钱。
 *
 * 它存在的理由：这个应用要能**零配置跑起来**。没有它，clone 下来的人第一句话就撞上
 * 「请先配 DEEPSEEK_API_TOKEN」，审批、提问、挂起、排队这些真正要展示的东西一个都看不到。
 *
 * **它不冒充 AI，按指令办事**：
 *
 * | 你发的消息里有 | 它做什么 |
 * |---|---|
 * | `run: <命令>` | 调 `bash` 跑这条命令，拿到结果再说一句话收尾 |
 * | `ask: <问题>` | 调 `ask-user` 问你这个问题 |
 * | `spawn: <agent> \| <prompt>` | 调 `spawn-agent`（同步；仅当工具列表含 `spawn-agent`） |
 * | `spawn-async: <agent> \| <prompt>` | 调 `spawn-agent`（`mode: "async"`） |
 * | `spawn-parallel: <agent1>: <prompt1> \|\| <agent2>: <prompt2>` | 同一步并发发出多个 `spawn-agent` |
 * | `msg-agent: <agentId> \| <message>` | 调 `message-agent` 给已有子代理续发消息或代答 |
 * | `wait-agents: <id1>, <id2>` | 调 `wait-agent` 等待指定子代理完成 |
 * | `stop-agent: <agentId>` | 调 `stop-agent` 停止指定子代理（或 `all`） |
 * | `list-agents:` | 调 `list-agents` 盘点已派出的子代理 |
 * | 都没有 | 把你的话复述一遍，一小段一小段地流出来 |
 *
 * **每一步看的是「上一条是不是工具结果」，不是调用次数**：一轮可能被[挂起](../../../../docs/terms.md)、
 * 几小时后在另一个进程里[恢复](../../../../docs/terms.md)，那时模型是新造的，计数从零开始。
 * 看提示词的最后一条就没有这个问题——是工具结果就收尾，不会又调一次工具。
 */
import type { LanguageModel } from 'ai';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';

import type { EnvLike } from '../env.js';
import { processEnv } from '../env.js';

/** 根据提示词体积估算演示模型的假用量，让自动压缩水位能反映大段输入。 */
function usageForPrompt(prompt: readonly { role: string; content: unknown }[]) {
  const serialized = JSON.stringify(prompt);
  const inputTotal = Math.max(8, Math.ceil(serialized.length / 4));
  return {
    inputTokens: {
      total: inputTotal,
      noCache: inputTotal,
      cacheRead: undefined,
      cacheWrite: undefined,
    },
    outputTokens: { total: 4, text: 4, reasoning: undefined },
  };
}

type DemoUsage = ReturnType<typeof usageForPrompt>;

/** 复述时每小段之间的间隔（毫秒）。留着可调是为了让一轮能跑得足够久——多副本测试要在中途杀进程。 */
function chunkDelayMs(env: EnvLike): number {
  const raw = env.CHAT_DEMO_DELAY_MS?.trim();
  if (raw === undefined || raw.length === 0) {
    return 30;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 30;
}

/** 指令：一行以 `run:` 或 `ask:` 开头（前后空格不计，大小写不计）。 */
interface DemoCommand {
  tool: 'bash' | 'ask-user';
  argument: string;
}

/** 子代理演示指令产出的单条工具调用。 */
export interface DemoToolCall {
  toolName:
    | 'spawn-agent'
    | 'message-agent'
    | 'wait-agent'
    | 'stop-agent'
    | 'list-agents';
  input: Record<string, unknown>;
}

function splitOnce(
  text: string,
  separator: string,
): [string, string] | undefined {
  const index = text.indexOf(separator);
  if (index === -1) {
    return undefined;
  }
  const left = text.slice(0, index).trim();
  const right = text.slice(index + separator.length).trim();
  if (left.length === 0 || right.length === 0) {
    return undefined;
  }
  return [left, right];
}

export function parseSubagentDemoCommand(
  text: string,
): DemoToolCall[] | undefined {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    const lower = trimmed.toLowerCase();

    if (lower.startsWith('spawn-async:')) {
      const pair = splitOnce(trimmed.slice('spawn-async:'.length).trim(), '|');
      if (pair !== undefined) {
        return [
          {
            toolName: 'spawn-agent',
            input: { agent: pair[0], prompt: pair[1], mode: 'async' },
          },
        ];
      }
      continue;
    }

    if (lower.startsWith('spawn-parallel:')) {
      const rawItems = trimmed
        .slice('spawn-parallel:'.length)
        .split('||')
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
      if (rawItems.length === 0) {
        continue;
      }
      const calls: DemoToolCall[] = [];
      let valid = true;
      for (const item of rawItems) {
        const pair = splitOnce(item, ':');
        if (pair === undefined) {
          valid = false;
          break;
        }
        calls.push({
          toolName: 'spawn-agent',
          input: { agent: pair[0], prompt: pair[1] },
        });
      }
      if (valid && calls.length > 0) {
        return calls;
      }
      continue;
    }

    if (lower.startsWith('spawn:')) {
      const pair = splitOnce(trimmed.slice('spawn:'.length).trim(), '|');
      if (pair !== undefined) {
        return [
          {
            toolName: 'spawn-agent',
            input: { agent: pair[0], prompt: pair[1] },
          },
        ];
      }
      continue;
    }

    if (lower.startsWith('msg-agent:')) {
      const pair = splitOnce(trimmed.slice('msg-agent:'.length).trim(), '|');
      if (pair !== undefined) {
        return [
          {
            toolName: 'message-agent',
            input: { agentId: pair[0], message: pair[1] },
          },
        ];
      }
      continue;
    }

    if (lower.startsWith('wait-agents:')) {
      const agentIds = trimmed
        .slice('wait-agents:'.length)
        .split(',')
        .map((id) => id.trim())
        .filter((id) => id.length > 0);
      if (agentIds.length > 0) {
        return [{ toolName: 'wait-agent', input: { agentIds } }];
      }
      continue;
    }

    if (lower.startsWith('stop-agent:')) {
      const agentId = trimmed.slice('stop-agent:'.length).trim();
      if (agentId.length > 0) {
        return [{ toolName: 'stop-agent', input: { agentId } }];
      }
      continue;
    }

    if (lower.startsWith('list-agents:')) {
      return [{ toolName: 'list-agents', input: {} }];
    }
  }
  return undefined;
}

export function parseDemoCommand(text: string): DemoCommand | undefined {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    const lower = trimmed.toLowerCase();
    if (lower.startsWith('run:')) {
      const argument = trimmed.slice('run:'.length).trim();
      if (argument.length > 0) {
        return { tool: 'bash', argument };
      }
    }
    if (lower.startsWith('ask:')) {
      const argument = trimmed.slice('ask:'.length).trim();
      if (argument.length > 0) {
        return { tool: 'ask-user', argument };
      }
    }
  }
  return undefined;
}

/**
 * 从提示词里取出**最后一条用户消息**的文字。
 *
 * 逐层判形状而不是断言：这串东西由 AI SDK 组装，内容部件的形状随版本演化，认不出来就当
 * 没有文字（模型退回复述空串），不该让一轮崩在这里。
 */
function textOfMessage(message: { role: string; content: unknown }): string {
  const { content } = message;
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  const texts: string[] = [];
  for (const part of content) {
    if (
      typeof part === 'object' &&
      part !== null &&
      'type' in part &&
      part.type === 'text' &&
      'text' in part &&
      typeof part.text === 'string'
    ) {
      texts.push(part.text);
    }
  }
  return texts.join('\n');
}

function lastUserText(
  prompt: readonly { role: string; content: unknown }[],
): string {
  for (let index = prompt.length - 1; index >= 0; index -= 1) {
    const message = prompt[index];
    if (message === undefined || message.role !== 'user') {
      continue;
    }
    return textOfMessage(message);
  }
  return '';
}

const COMPACTION_PROMPT_MARKER = 'Summarize the earlier conversation';
const COMPACTION_SECTION_MARKER = '1. Primary Request and User Constraints';
const COMPACTION_INSTRUCTIONS_MARKER =
  'Additional User Compaction Instructions:';

function isCompactionPrompt(text: string): boolean {
  return (
    text.includes(COMPACTION_PROMPT_MARKER) &&
    text.includes(COMPACTION_SECTION_MARKER)
  );
}

function buildDemoCompactionSummary(
  prompt: readonly { role: string; content: unknown }[],
  instructionText: string,
): string {
  const earlierUserHighlights: string[] = [];
  for (let index = 0; index < prompt.length - 1; index += 1) {
    const message = prompt[index];
    if (message === undefined || message.role !== 'user') {
      continue;
    }
    const snippet = textOfMessage(message).replaceAll(/\s+/g, ' ').trim();
    if (snippet.length > 0) {
      earlierUserHighlights.push(snippet.slice(0, 120));
    }
  }
  const instructionsIndex = instructionText.indexOf(
    COMPACTION_INSTRUCTIONS_MARKER,
  );
  const customInstructions =
    instructionsIndex >= 0 ?
      instructionText
        .slice(instructionsIndex + COMPACTION_INSTRUCTIONS_MARKER.length)
        .trim()
    : '';
  const highlights =
    earlierUserHighlights.length > 0 ?
      earlierUserHighlights
        .slice(-5)
        .map((line) => `- ${line}`)
        .join('\n')
    : '- （无早期用户发言）';
  return [
    '1. Primary Request and User Constraints',
    highlights,
    ...(customInstructions.length > 0 ?
      [`- 压缩指令：${customInstructions}`]
    : []),
    '',
    '2. Completed Work & File References',
    '- 已由演示模型汇总上述对话历史。',
    '',
    '3. Key Decisions & Rationale',
    '- 保留早期用户需求重点，未做额外假设。',
    '',
    '4. Errors, Fixes & Abandoned Approaches',
    '- 无。',
    '',
    '5. Current Working State',
    '- 上下文已压缩为检查点。',
    '',
    '6. Next Steps',
    '- 等待或执行用户后续指令。',
  ].join('\n');
}

/** 把一段话切成小块，好让它一小段一小段地流出来。 */
function chunksOf(text: string, size = 12): string[] {
  const pieces: string[] = [];
  for (let index = 0; index < text.length; index += size) {
    pieces.push(text.slice(index, index + size));
  }
  return pieces.length > 0 ? pieces : [''];
}

function textStream(
  text: string,
  delayMs: number,
  usage: DemoUsage,
): ReadableStream {
  const deltas = chunksOf(text).map((delta) => ({
    type: 'text-delta' as const,
    id: 't1',
    delta,
  }));
  return simulateReadableStream({
    chunks: [
      { type: 'stream-start' as const, warnings: [] },
      { type: 'text-start' as const, id: 't1' },
      ...deltas,
      { type: 'text-end' as const, id: 't1' },
      {
        type: 'finish' as const,
        finishReason: { unified: 'stop' as const, raw: undefined },
        usage,
      },
    ],
    initialDelayInMs: null,
    chunkDelayInMs: delayMs,
  });
}

function toolCallsStream(
  calls: readonly { toolName: string; input: Record<string, unknown> }[],
  usage: DemoUsage,
): ReadableStream {
  return simulateReadableStream({
    chunks: [
      { type: 'stream-start' as const, warnings: [] },
      ...calls.map((call) => ({
        type: 'tool-call' as const,
        toolCallId: `call-${crypto.randomUUID()}`,
        toolName: call.toolName,
        input: JSON.stringify(call.input),
      })),
      {
        type: 'finish' as const,
        finishReason: { unified: 'tool-calls' as const, raw: undefined },
        usage,
      },
    ],
    initialDelayInMs: null,
    chunkDelayInMs: null,
  });
}

function toolCallStream(
  tool: 'bash' | 'ask-user',
  argument: string,
  usage: DemoUsage,
): ReadableStream {
  const input =
    tool === 'bash' ? { command: argument } : { question: argument };
  return toolCallsStream([{ toolName: tool, input }], usage);
}

const HINT =
  '（这是演示模型，没配模型 key。想看工具调用就发 "run: ls -la"，想看提问卡片就发 "ask: 你的问题"。）';

/**
 * 这一步该产出什么。**单独一个函数**，测试直接喂提示词给它，不必绕过 AI SDK 的类型去
 * 拼一次假调用。
 */
export function demoStreamFor(
  prompt: readonly { role: string; content: unknown }[],
  env: EnvLike = processEnv(),
  availableTools?: readonly { name: string }[],
): ReadableStream {
  const delayMs = chunkDelayMs(env);
  const usage = usageForPrompt(prompt);
  // 上一条是工具结果 = 这次调用已经有人答过了：说一句收尾，别再调一次工具。
  if (prompt.at(-1)?.role === 'tool') {
    return textStream('好了，上面那步的结果我拿到了。', delayMs, usage);
  }
  const text = lastUserText(prompt);
  if (isCompactionPrompt(text)) {
    return textStream(buildDemoCompactionSummary(prompt, text), delayMs, usage);
  }
  const subagentCalls = parseSubagentDemoCommand(text);
  if (subagentCalls !== undefined) {
    if (availableTools !== undefined) {
      const names = new Set(availableTools.map((tool) => tool.name));
      const missing = subagentCalls.find((call) => !names.has(call.toolName));
      if (missing !== undefined) {
        return textStream(
          `当前可用工具里没有 "${missing.toolName}"，无法执行该指令。`,
          delayMs,
          usage,
        );
      }
    }
    return toolCallsStream(subagentCalls, usage);
  }
  const command = parseDemoCommand(text);
  if (command !== undefined) {
    return toolCallStream(command.tool, command.argument, usage);
  }
  return textStream(
    text.length > 0 ? `你说：${text}\n\n${HINT}` : HINT,
    delayMs,
    usage,
  );
}

export function createDemoModel(env: EnvLike = processEnv()): LanguageModel {
  return new MockLanguageModelV4({
    doStream: ({ prompt, tools }) =>
      Promise.resolve({ stream: demoStreamFor(prompt, env, tools) }),
  });
}
