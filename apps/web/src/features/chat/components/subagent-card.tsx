/**
 * 子代理引用折叠卡片与并行进度组（docs/logic/orchestration/tech/subagent.md §3.3）。
 *
 * 折叠/展开按钮（`subagent-card-toggle`）仅负责打开或收起按需挂载的子账本抽屉，
 * 与冒泡审批卡片（`subagent-approval-card`）保持兄弟节点关系，避免按钮语义嵌套歧义。
 */
import type { RunkoUIMessage } from '@runko/core';
import { BotIcon, ChevronRightIcon } from 'lucide-react';
import { useState } from 'react';

import { Shimmer } from '@/components/ai-elements/shimmer';
import { cn } from '@/lib/utils';

import type { SubagentCardView } from '../subagents';
import {
  findSubagentPendingCalls,
  formatSubagentUsageCompact,
} from '../subagents';
import { formatDuration } from '../timeline';
import { useSubagentStream } from '../use-subagent-stream';
import { ApprovalCard } from './approval-card';
import { QuestionCard } from './question-card';
import { SubagentStatusBadge } from './subagent-status-badge';

function noopDecision(): void {
  /* 设计工作台只展示静态形态 */
}

function SubagentApprovalContent({
  childConversationId,
  agentName,
  messages,
  loading,
  error,
  submittingCallIds,
  locallyExpiredCallIds,
  onSubmitApproval,
  onSubmitAnswer,
}: {
  childConversationId: string;
  agentName: string;
  messages: readonly RunkoUIMessage[];
  loading: boolean;
  error: string | undefined;
  submittingCallIds: ReadonlySet<string>;
  locallyExpiredCallIds: ReadonlySet<string>;
  onSubmitApproval: (
    callId: string,
    behavior: 'allow' | 'allow-session' | 'deny',
  ) => void;
  onSubmitAnswer: (callId: string, answer: string) => void;
}) {
  const pendingCalls = findSubagentPendingCalls(messages);

  if (loading && pendingCalls.length === 0) {
    return (
      <div
        data-testid="subagent-approval-card"
        data-subagent-id={childConversationId}
        className="border-border border-t px-2.5 py-2 text-xs"
      >
        <Shimmer duration={1}>正在加载子代理待审批请求…</Shimmer>
      </div>
    );
  }

  if (error !== undefined && pendingCalls.length === 0) {
    return (
      <div
        data-testid="subagent-approval-card"
        data-subagent-id={childConversationId}
        className="border-border text-destructive border-t px-2.5 py-2 text-xs"
      >
        加载子代理待审批请求失败：{error}
      </div>
    );
  }

  if (pendingCalls.length === 0) {
    return null;
  }

  return (
    <div
      data-testid="subagent-approval-card"
      data-subagent-id={childConversationId}
      className="border-border bg-muted/30 flex flex-col gap-2 border-t p-2.5"
    >
      <div className="text-muted-foreground flex items-center gap-1.5 text-[0.6875rem]">
        <BotIcon className="size-3 shrink-0" aria-hidden="true" />
        <span>来自子代理 {agentName} 的待处理请求</span>
      </div>
      {pendingCalls.map((pending) =>
        pending.kind === 'approval' ?
          <ApprovalCard
            key={pending.part.toolCallId}
            part={pending.part}
            submitting={submittingCallIds.has(pending.part.toolCallId)}
            expired={locallyExpiredCallIds.has(pending.part.toolCallId)}
            onDecide={(behavior) => {
              onSubmitApproval(pending.part.toolCallId, behavior);
            }}
          />
        : <QuestionCard
            key={pending.part.toolCallId}
            part={pending.part}
            submitting={submittingCallIds.has(pending.part.toolCallId)}
            expired={locallyExpiredCallIds.has(pending.part.toolCallId)}
            onAnswer={(answer) => {
              onSubmitAnswer(pending.part.toolCallId, answer);
            }}
          />,
      )}
    </div>
  );
}

const EMPTY_CALL_IDS: ReadonlySet<string> = new Set();

function LiveSubagentApproval({
  childConversationId,
  agentName,
  onSettled,
}: {
  childConversationId: string;
  agentName: string;
  onSettled?: () => void;
}) {
  const stream = useSubagentStream(childConversationId, true, onSettled);
  return (
    <SubagentApprovalContent
      childConversationId={childConversationId}
      agentName={agentName}
      messages={stream.messages}
      loading={stream.loading}
      error={stream.error}
      submittingCallIds={stream.submittingCallIds}
      locallyExpiredCallIds={stream.locallyExpiredCallIds}
      onSubmitApproval={stream.submitApproval}
      onSubmitAnswer={stream.submitAnswer}
    />
  );
}

function PreviewSubagentApproval({
  childConversationId,
  agentName,
  messages,
}: {
  childConversationId: string;
  agentName: string;
  messages: readonly RunkoUIMessage[];
}) {
  const [decided, setDecided] = useState(false);
  return (
    <SubagentApprovalContent
      childConversationId={childConversationId}
      agentName={agentName}
      messages={decided ? [] : messages}
      loading={false}
      error={undefined}
      submittingCallIds={EMPTY_CALL_IDS}
      locallyExpiredCallIds={EMPTY_CALL_IDS}
      onSubmitApproval={() => {
        setDecided(true);
        noopDecision();
      }}
      onSubmitAnswer={() => {
        setDecided(true);
        noopDecision();
      }}
    />
  );
}

export function SubagentCard({
  card,
  drawerOpen = false,
  onToggleDrawer,
  onRefreshSubagents,
  previewApprovalMessages,
}: {
  card: SubagentCardView;
  drawerOpen?: boolean;
  onToggleDrawer?: (childConversationId: string) => void;
  onRefreshSubagents?: () => void;
  previewApprovalMessages?: readonly RunkoUIMessage[];
}) {
  const usageLabel = formatSubagentUsageCompact(card.usage);
  const metaParts: string[] = [];
  if (card.durationMs !== undefined) {
    metaParts.push(formatDuration(card.durationMs));
  }
  if (usageLabel !== undefined) {
    metaParts.push(usageLabel);
  }
  const usageText = metaParts.join(' · ');
  const showProgress =
    card.progressText !== undefined &&
    (card.displayStatus === 'running' ||
      card.displayStatus === 'awaiting-human' ||
      card.displayStatus === 'awaiting-parent' ||
      card.summary === undefined);

  return (
    <article
      data-testid="subagent-card"
      data-subagent-id={card.childConversationId}
      data-subagent-name={card.agentName}
      data-subagent-status={card.displayStatus}
      className={cn(
        'border-border bg-card overflow-hidden rounded-lg border text-xs',
        card.displayStatus === 'awaiting-human' && 'border-amber-500/40',
        card.displayStatus === 'failed' && 'border-destructive/40',
      )}
    >
      <button
        type="button"
        data-testid="subagent-card-toggle"
        aria-expanded={drawerOpen}
        onClick={() => {
          onToggleDrawer?.(card.childConversationId);
        }}
        className="hover:bg-muted/50 focus-visible:ring-ring/50 flex w-full items-center gap-2 px-2.5 py-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset"
      >
        <BotIcon
          className="text-muted-foreground size-3.5 shrink-0"
          aria-hidden="true"
        />
        <span className="text-foreground truncate font-mono text-xs font-medium">
          {card.agentName}
        </span>
        <SubagentStatusBadge
          status={card.displayStatus}
          testId="subagent-card-status"
        />
        {usageText.length > 0 && (
          <span
            data-testid="subagent-card-usage"
            className="text-muted-foreground ml-auto shrink-0 font-mono text-[0.6875rem] tabular-nums"
          >
            {usageText}
          </span>
        )}
        <ChevronRightIcon
          className={cn(
            'text-muted-foreground size-3.5 shrink-0 transition-transform',
            usageText.length === 0 && 'ml-auto',
            drawerOpen && 'rotate-90',
          )}
          aria-hidden="true"
        />
      </button>

      {(showProgress || card.summary !== undefined) && (
        <div className="border-border/60 flex flex-col gap-1 border-t px-2.5 py-1.5">
          {showProgress && card.progressText !== undefined && (
            <div
              data-testid="subagent-card-progress"
              className="text-muted-foreground line-clamp-2 text-xs leading-relaxed"
            >
              {card.displayStatus === 'running' ?
                <Shimmer as="span" duration={1.4}>
                  {card.progressText}
                </Shimmer>
              : card.progressText}
            </div>
          )}
          {card.summary !== undefined && (
            <p
              data-testid="subagent-card-summary"
              className="text-foreground/90 line-clamp-3 text-xs leading-relaxed whitespace-pre-wrap"
            >
              {card.summary}
            </p>
          )}
        </div>
      )}

      {card.displayStatus === 'awaiting-human' &&
        (previewApprovalMessages !== undefined ?
          <PreviewSubagentApproval
            childConversationId={card.childConversationId}
            agentName={card.agentName}
            messages={previewApprovalMessages}
          />
        : <LiveSubagentApproval
            childConversationId={card.childConversationId}
            agentName={card.agentName}
            onSettled={onRefreshSubagents}
          />)}
    </article>
  );
}

/** 渲染同一消息内的一组子代理卡片；≥2 张时包裹并行进度组容器。 */
export function SubagentCardGroup({
  cards,
  openDrawerId,
  onToggleDrawer,
  onRefreshSubagents,
  previewApprovalMessagesById,
}: {
  cards: readonly SubagentCardView[];
  openDrawerId?: string;
  onToggleDrawer?: (childConversationId: string) => void;
  onRefreshSubagents?: () => void;
  previewApprovalMessagesById?: ReadonlyMap<string, readonly RunkoUIMessage[]>;
}) {
  if (cards.length === 0) {
    return null;
  }

  const rendered = cards.map((card) => (
    <SubagentCard
      key={card.childConversationId}
      card={card}
      drawerOpen={openDrawerId === card.childConversationId}
      onToggleDrawer={onToggleDrawer}
      onRefreshSubagents={onRefreshSubagents}
      previewApprovalMessages={previewApprovalMessagesById?.get(
        card.childConversationId,
      )}
    />
  ));

  if (cards.length >= 2) {
    return (
      <div
        data-testid="subagent-progress-group"
        className="mb-2 grid grid-cols-1 gap-2 sm:grid-cols-2"
      >
        {rendered}
      </div>
    );
  }

  return <div className="mb-2 flex flex-col gap-2">{rendered}</div>;
}
