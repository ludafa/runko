/**
 * 子代理视图整形纯逻辑（docs/logic/orchestration/tech/subagent.md §3.3、附录 B）。
 *
 * 把父账本里的持久 `data-subagent-ref`、工具输出摘要、直播 `data-subagent-progress`
 * 与 `GET /api/chat/conversations/:id/subagents` 快照按 `childConversationId` 合并成
 * 折叠卡与总览列表的展示模型，并从子会话账本提取文件改动 / diff 预览与待裁决冒泡项。
 */
import type {
  RunkoUIMessage,
  SubagentPhase,
  SubagentRefData,
  Usage,
} from '@runko/core';
import { z } from 'zod';

import type {
  LiveSubagentProgress,
  SubagentEscalation,
  SubagentStatus,
  SubagentSummary,
} from './schema';
import type { RunkoToolPart } from './timeline';
import { findWaitingCallIds, isRunkoToolPart, toolPartName } from './timeline';

export type SubagentDisplayStatus =
  | 'running'
  | 'awaiting-human'
  | 'awaiting-parent'
  | 'completed'
  | 'stopped'
  | 'failed';

export function toDisplaySubagentStatus(
  status: SubagentStatus,
): SubagentDisplayStatus {
  return status === 'aborted' ? 'stopped' : status;
}

export const SUBAGENT_STATUS_LABEL: Record<SubagentDisplayStatus, string> = {
  running: '运行中',
  'awaiting-human': '等待审批',
  'awaiting-parent': '等待父代理',
  completed: '已完成',
  stopped: '已停止',
  failed: '失败',
};

export function phaseToSubagentStatus(phase: SubagentPhase): SubagentStatus {
  return phase === 'started' ? 'running' : phase;
}

export function isActiveSubagentStatus(status: SubagentStatus): boolean {
  return status !== 'completed' && status !== 'failed' && status !== 'aborted';
}

/** 固定千分位格式化（不依赖 ICU locale）。 */
function formatTokenCount(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function resolveTotalTokens(usage: Usage): number | undefined {
  if (usage.totalTokens !== undefined) {
    return usage.totalTokens;
  }
  if (usage.inputTokens !== undefined || usage.outputTokens !== undefined) {
    return (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
  }
  return undefined;
}

export function formatSubagentUsageCompact(
  usage: Usage | undefined,
): string | undefined {
  if (usage === undefined) {
    return undefined;
  }
  const total = resolveTotalTokens(usage);
  if (total === undefined) {
    return undefined;
  }
  return `${formatTokenCount(total)} tok`;
}

export function formatSubagentUsageDetail(
  usage: Usage | undefined,
): string | undefined {
  if (usage === undefined) {
    return undefined;
  }
  const parts: string[] = [];
  const total = resolveTotalTokens(usage);
  if (total !== undefined) {
    parts.push(`共计 ${formatTokenCount(total)} tokens`);
  }
  if (usage.inputTokens !== undefined) {
    parts.push(`输入 ${formatTokenCount(usage.inputTokens)}`);
  }
  if (usage.outputTokens !== undefined) {
    parts.push(`输出 ${formatTokenCount(usage.outputTokens)}`);
  }
  if (usage.cachedInputTokens !== undefined) {
    parts.push(`缓存 ${formatTokenCount(usage.cachedInputTokens)}`);
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

export interface SubagentCardView {
  childConversationId: string;
  parentCallId: string;
  agentName: string;
  wireStatus: SubagentStatus;
  displayStatus: SubagentDisplayStatus;
  statusLabel: string;
  progressText: string | undefined;
  summary: string | undefined;
  durationMs: number | undefined;
  usage: Usage | undefined;
  escalation: SubagentEscalation | undefined;
  depth: number | undefined;
  createdAt: number | undefined;
  settledAt: number | undefined;
}

const usageLikeSchema = z.object({
  inputTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  totalTokens: z.number().optional(),
  cachedInputTokens: z.number().optional(),
});

const subagentOutputItemSchema = z.object({
  agentId: z.string(),
  agent: z.string().optional(),
  status: z
    .enum([
      'running',
      'awaiting-human',
      'awaiting-parent',
      'completed',
      'failed',
      'aborted',
    ])
    .optional(),
  summary: z.string().optional(),
  durationMs: z.number().optional(),
  usage: usageLikeSchema.optional(),
});

const waitAgentOutputSchema = z.object({
  agents: z.array(subagentOutputItemSchema),
});

type SubagentToolOutput = z.infer<typeof subagentOutputItemSchema>;

function collectToolOutputsByChild(
  messages: readonly RunkoUIMessage[],
): Map<string, SubagentToolOutput> {
  const outputs = new Map<string, SubagentToolOutput>();
  for (const message of messages) {
    if (message.role !== 'assistant') {
      continue;
    }
    for (const part of message.parts) {
      if (!isRunkoToolPart(part) || part.state !== 'output-available') {
        continue;
      }
      const name = toolPartName(part);
      if (name === 'spawn-agent') {
        const parsed = subagentOutputItemSchema.safeParse(part.output);
        if (parsed.success) {
          outputs.set(parsed.data.agentId, parsed.data);
        }
      } else if (name === 'wait-agent') {
        const parsed = waitAgentOutputSchema.safeParse(part.output);
        if (parsed.success) {
          for (const item of parsed.data.agents) {
            outputs.set(item.agentId, item);
          }
        }
      }
    }
  }
  return outputs;
}

function mergeRef(
  prior: SubagentRefData | undefined,
  next: SubagentRefData,
): SubagentRefData {
  if (prior === undefined) {
    return next;
  }
  return {
    ...prior,
    ...next,
    durationMs: next.durationMs ?? prior.durationMs,
    usage: next.usage ?? prior.usage,
  };
}

function isTerminalStatus(status: SubagentStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'aborted';
}

export function buildSubagentCardView(params: {
  childConversationId: string;
  ref?: SubagentRefData;
  summary?: SubagentSummary;
  liveProgress?: LiveSubagentProgress;
  toolOutput?: SubagentToolOutput;
  lastFetchedProgressOrder: number;
}): SubagentCardView {
  const {
    childConversationId,
    ref,
    summary,
    liveProgress,
    toolOutput,
    lastFetchedProgressOrder,
  } = params;

  const liveIsNewer =
    liveProgress !== undefined && liveProgress.order > lastFetchedProgressOrder;
  const wireStatus: SubagentStatus =
    liveIsNewer ? phaseToSubagentStatus(liveProgress.data.phase)
    : summary !== undefined ? summary.status
    : liveProgress !== undefined ?
      phaseToSubagentStatus(liveProgress.data.phase)
    : ref !== undefined ? ref.status
    : (toolOutput?.status ?? 'running');

  const displayStatus = toDisplaySubagentStatus(wireStatus);
  const progressRaw = liveProgress?.data.text.trim();
  const progressText =
    progressRaw !== undefined && progressRaw.length > 0 ? progressRaw
    : wireStatus === 'awaiting-parent' && summary?.escalation !== undefined ?
      summary.escalation.question
    : undefined;

  const summaryText =
    summary?.summary ??
    toolOutput?.summary ??
    (isTerminalStatus(wireStatus) ? progressText : undefined);

  const durationMs =
    ref?.durationMs ??
    toolOutput?.durationMs ??
    (summary?.settledAt !== undefined ?
      Math.max(0, summary.settledAt - summary.createdAt)
    : undefined);

  return {
    childConversationId,
    parentCallId:
      summary?.parentCallId ??
      ref?.callId ??
      liveProgress?.data.callId ??
      childConversationId,
    agentName:
      summary?.agentName ??
      ref?.agentName ??
      liveProgress?.data.agentName ??
      toolOutput?.agent ??
      'subagent',
    wireStatus,
    displayStatus,
    statusLabel: SUBAGENT_STATUS_LABEL[displayStatus],
    progressText,
    summary: summaryText,
    durationMs,
    usage: summary?.usage ?? ref?.usage ?? toolOutput?.usage,
    escalation: summary?.escalation,
    depth: summary?.depth,
    createdAt: summary?.createdAt,
    settledAt: summary?.settledAt,
  };
}

/**
 * 把全部子代理按首次出现的消息分组，同一消息内的多个子代理合并为一组以便包裹并行容器。
 * 同一 `childConversationId` 跨消息重复出现时只保留首处渲染位，但状态/摘要/用量取最新合并结果。
 */
export function extractSubagentCardsByMessage(params: {
  messages: readonly RunkoUIMessage[];
  summaries: readonly SubagentSummary[];
  progressById: ReadonlyMap<string, LiveSubagentProgress>;
  lastFetchedProgressOrder: number;
}): {
  cardsByMessageId: Map<string, SubagentCardView[]>;
  allCardsById: Map<string, SubagentCardView>;
} {
  const { messages, summaries, progressById, lastFetchedProgressOrder } =
    params;

  const summaryById = new Map<string, SubagentSummary>();
  const summaryIdsByParentCall = new Map<string, string[]>();
  for (const summary of summaries) {
    summaryById.set(summary.childConversationId, summary);
    const list = summaryIdsByParentCall.get(summary.parentCallId) ?? [];
    list.push(summary.childConversationId);
    summaryIdsByParentCall.set(summary.parentCallId, list);
  }

  const latestRefById = new Map<string, SubagentRefData>();
  const firstMessageByChild = new Map<string, string>();
  const messageOrderById = new Map<string, string[]>();

  const claimChild = (messageId: string, childId: string): void => {
    if (firstMessageByChild.has(childId)) {
      return;
    }
    firstMessageByChild.set(childId, messageId);
    const list = messageOrderById.get(messageId) ?? [];
    list.push(childId);
    messageOrderById.set(messageId, list);
  };

  for (const message of messages) {
    if (message.role !== 'assistant') {
      continue;
    }
    for (const part of message.parts) {
      if (part.type === 'data-subagent-ref') {
        const childId = part.data.childConversationId;
        latestRefById.set(
          childId,
          mergeRef(latestRefById.get(childId), part.data),
        );
        claimChild(message.id, childId);
      } else if (
        isRunkoToolPart(part) &&
        toolPartName(part) === 'spawn-agent'
      ) {
        const matched = summaryIdsByParentCall.get(part.toolCallId);
        if (matched !== undefined) {
          for (const childId of matched) {
            claimChild(message.id, childId);
          }
        }
      }
    }
  }

  const toolOutputsByChild = collectToolOutputsByChild(messages);
  const allChildIds = new Set<string>([
    ...latestRefById.keys(),
    ...summaryById.keys(),
    ...progressById.keys(),
  ]);

  const allCardsById = new Map<string, SubagentCardView>();
  for (const childId of allChildIds) {
    allCardsById.set(
      childId,
      buildSubagentCardView({
        childConversationId: childId,
        ref: latestRefById.get(childId),
        summary: summaryById.get(childId),
        liveProgress: progressById.get(childId),
        toolOutput: toolOutputsByChild.get(childId),
        lastFetchedProgressOrder,
      }),
    );
  }

  const cardsByMessageId = new Map<string, SubagentCardView[]>();
  for (const [messageId, childIds] of messageOrderById) {
    const cards: SubagentCardView[] = [];
    for (const childId of childIds) {
      const card = allCardsById.get(childId);
      if (card !== undefined) {
        cards.push(card);
      }
    }
    if (cards.length > 0) {
      cardsByMessageId.set(messageId, cards);
    }
  }

  return { cardsByMessageId, allCardsById };
}

export function buildSubagentOverviewList(params: {
  summaries: readonly SubagentSummary[];
  progressById: ReadonlyMap<string, LiveSubagentProgress>;
  lastFetchedProgressOrder: number;
}): SubagentCardView[] {
  const { summaries, progressById, lastFetchedProgressOrder } = params;
  return summaries.map((summary) =>
    buildSubagentCardView({
      childConversationId: summary.childConversationId,
      summary,
      liveProgress: progressById.get(summary.childConversationId),
      lastFetchedProgressOrder,
    }),
  );
}

// ---- 子账本文件改动与 diff 提取 ----

export interface SubagentFileChange {
  path: string;
  kind: 'add' | 'update' | 'delete';
}

export interface SubagentDiffHunk {
  path: string;
  kind: 'add' | 'update' | 'delete';
  lines: { kind: 'context' | 'add' | 'remove'; text: string }[];
}

export interface SubagentDiffSummary {
  changes: SubagentFileChange[];
  hunks: SubagentDiffHunk[];
}

const editFileInputSchema = z.object({
  path: z.string(),
  old_string: z.string(),
  new_string: z.string(),
});

const writeFileInputSchema = z.object({
  path: z.string(),
  content: z.string(),
});

const deleteFileInputSchema = z.object({
  path: z.string(),
});

const diffObjectOutputSchema = z.object({
  diff: z.string(),
  path: z.string().optional(),
});

const MAX_PREVIEW_LINES = 80;

function toPrefixedLines(
  text: string,
  kind: 'add' | 'remove',
): { kind: 'add' | 'remove'; text: string }[] {
  const lines = text.split('\n').slice(0, MAX_PREVIEW_LINES);
  return lines.map((line) => ({ kind, text: line }));
}

function parseUnifiedDiffLines(
  diffText: string,
): { kind: 'context' | 'add' | 'remove'; text: string }[] {
  const lines = diffText.split('\n').slice(0, MAX_PREVIEW_LINES);
  return lines.map((line) => {
    if (line.startsWith('+') && !line.startsWith('+++')) {
      return { kind: 'add', text: line.slice(1) };
    }
    if (line.startsWith('-') && !line.startsWith('---')) {
      return { kind: 'remove', text: line.slice(1) };
    }
    return { kind: 'context', text: line };
  });
}

function looksLikeUnifiedDiff(text: string): boolean {
  return (
    text.includes('@@') ||
    (text.includes('\n--- ') && text.includes('\n+++ ')) ||
    (text.startsWith('--- ') && text.includes('\n+++ '))
  );
}

/** 从子会话账本的 `data-file-change` 与文件/diff 工具部件汇总改动预览。 */
export function extractSubagentDiffs(
  messages: readonly RunkoUIMessage[],
): SubagentDiffSummary {
  const changeByPath = new Map<string, SubagentFileChange['kind']>();
  const hunks: SubagentDiffHunk[] = [];

  for (const message of messages) {
    if (message.role !== 'assistant') {
      continue;
    }
    for (const part of message.parts) {
      if (part.type === 'data-file-change') {
        for (const change of part.data.changes) {
          changeByPath.set(change.path, change.kind);
        }
        continue;
      }
      if (!isRunkoToolPart(part) || part.state !== 'output-available') {
        continue;
      }
      const name = toolPartName(part);
      if (name === 'edit-file') {
        const parsed = editFileInputSchema.safeParse(part.input);
        if (parsed.success) {
          if (!changeByPath.has(parsed.data.path)) {
            changeByPath.set(parsed.data.path, 'update');
          }
          hunks.push({
            path: parsed.data.path,
            kind: 'update',
            lines: [
              ...toPrefixedLines(parsed.data.old_string, 'remove'),
              ...toPrefixedLines(parsed.data.new_string, 'add'),
            ],
          });
        }
        continue;
      }
      if (name === 'write-file') {
        const parsed = writeFileInputSchema.safeParse(part.input);
        if (parsed.success) {
          const existingKind = changeByPath.get(parsed.data.path) ?? 'add';
          changeByPath.set(parsed.data.path, existingKind);
          hunks.push({
            path: parsed.data.path,
            kind: existingKind,
            lines: toPrefixedLines(parsed.data.content, 'add'),
          });
        }
        continue;
      }
      if (name === 'delete-file') {
        const parsed = deleteFileInputSchema.safeParse(part.input);
        if (parsed.success) {
          changeByPath.set(parsed.data.path, 'delete');
        }
        continue;
      }
      if (
        typeof part.output === 'string' &&
        looksLikeUnifiedDiff(part.output)
      ) {
        hunks.push({
          path: name,
          kind: 'update',
          lines: parseUnifiedDiffLines(part.output),
        });
        continue;
      }
      const parsedDiff = diffObjectOutputSchema.safeParse(part.output);
      if (parsedDiff.success && parsedDiff.data.diff.trim().length > 0) {
        const path = parsedDiff.data.path ?? name;
        if (parsedDiff.data.path !== undefined && !changeByPath.has(path)) {
          changeByPath.set(path, 'update');
        }
        hunks.push({
          path,
          kind: 'update',
          lines: parseUnifiedDiffLines(parsedDiff.data.diff),
        });
      }
    }
  }

  const changes: SubagentFileChange[] = [];
  for (const [path, kind] of changeByPath) {
    changes.push({ path, kind });
  }
  return { changes, hunks };
}

// ---- 子会话冒泡审批与提问提取 ----

export type SubagentPendingCall =
  | {
      kind: 'approval';
      part: Extract<RunkoToolPart, { state: 'approval-requested' }>;
    }
  | {
      kind: 'question';
      part: Extract<RunkoToolPart, { state: 'input-available' }>;
    };

/**
 * 找出子会话里仍待人工裁决的审批与提问部件（含已挂起但尚未结清的调用）。
 */
export function findSubagentPendingCalls(
  messages: readonly RunkoUIMessage[],
): SubagentPendingCall[] {
  const waitingIds = findWaitingCallIds(messages);
  let lastTurnEndIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.metadata?.status !== undefined) {
      lastTurnEndIndex = i;
      break;
    }
  }

  const results: SubagentPendingCall[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (message === undefined || message.role !== 'assistant') {
      continue;
    }
    const isLiveTail = i > lastTurnEndIndex;
    for (const part of message.parts) {
      if (!isRunkoToolPart(part)) {
        continue;
      }
      const isPendingHere = isLiveTail || waitingIds.has(part.toolCallId);
      if (!isPendingHere) {
        continue;
      }
      if (part.state === 'approval-requested') {
        results.push({ kind: 'approval', part });
      } else if (
        toolPartName(part) === 'ask-user' &&
        part.state === 'input-available'
      ) {
        results.push({ kind: 'question', part });
      }
    }
  }
  return results;
}
