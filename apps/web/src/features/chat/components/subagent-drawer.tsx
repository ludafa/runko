/**
 * 子代理账本抽屉（按需挂载：仅在用户点开某张子代理卡片或总览条目时才渲染并订阅子会话）。
 */
import type { RunkoUIMessage } from '@runko/core';
import { BotIcon, FileDiffIcon, XIcon } from 'lucide-react';
import { useMemo } from 'react';

import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { cn } from '@/lib/utils';

import type { SubagentCardView } from '../subagents';
import { extractSubagentDiffs, formatSubagentUsageDetail } from '../subagents';
import { formatDuration } from '../timeline';
import { useSubagentStream } from '../use-subagent-stream';
import { FileChangeBadges } from './file-change-badges';
import { MessageEntry } from './message-entry';
import { SubagentStatusBadge } from './subagent-status-badge';

const EMPTY_CALL_IDS: ReadonlySet<string> = new Set();

function noopDecision(): void {
  /* 设计工作台只展示静态内容 */
}

function SubagentDrawerBody({
  card,
  messages,
  loading,
  error,
  turnActive,
  waitingCallIds,
  submittingCallIds,
  locallyExpiredCallIds,
  onSubmitApproval,
  onSubmitAnswer,
  onClose,
}: {
  card: SubagentCardView;
  messages: readonly RunkoUIMessage[];
  loading: boolean;
  error: string | undefined;
  turnActive: boolean;
  waitingCallIds: ReadonlySet<string>;
  submittingCallIds: ReadonlySet<string>;
  locallyExpiredCallIds: ReadonlySet<string>;
  onSubmitApproval: (
    callId: string,
    behavior: 'allow' | 'allow-session' | 'deny',
  ) => void;
  onSubmitAnswer: (callId: string, answer: string) => void;
  onClose: () => void;
}) {
  const diffs = useMemo(() => extractSubagentDiffs(messages), [messages]);
  const usageDetail = formatSubagentUsageDetail(card.usage);
  const settledMessageIds = useMemo(() => {
    const ids = new Set<string>();
    let seenTurnEnd = false;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (msg === undefined) {
        continue;
      }
      if (seenTurnEnd) {
        ids.add(msg.id);
        continue;
      }
      if (msg.metadata?.status !== undefined) {
        seenTurnEnd = true;
        ids.add(msg.id);
      }
    }
    return ids;
  }, [messages]);

  const hasDiff = diffs.changes.length > 0 || diffs.hunks.length > 0;

  return (
    <Sheet
      open
      onOpenChange={(next) => {
        if (!next) {
          onClose();
        }
      }}
    >
      <SheetContent
        side="right"
        showCloseButton={false}
        role="dialog"
        aria-label="子代理详情"
        data-testid="subagent-drawer"
        className="w-full gap-0 sm:max-w-2xl"
      >
        <SheetHeader className="border-border shrink-0 gap-2 border-b pr-12">
          <div className="flex flex-wrap items-center gap-2">
            <BotIcon
              className="text-muted-foreground size-4 shrink-0"
              aria-hidden="true"
            />
            <SheetTitle className="font-mono text-sm">
              {card.agentName}
            </SheetTitle>
            <SubagentStatusBadge
              status={card.displayStatus}
              testId="subagent-drawer-status"
            />
            {card.durationMs !== undefined && (
              <span className="text-muted-foreground font-mono text-xs tabular-nums">
                {formatDuration(card.durationMs)}
              </span>
            )}
          </div>
          <SheetDescription className="flex flex-col gap-1 text-xs">
            <span className="flex flex-wrap items-center gap-1.5">
              <span>子会话 ID：</span>
              <code
                data-testid="subagent-drawer-agent-id"
                className="bg-muted text-foreground rounded-sm px-1.5 py-0.5 font-mono text-[0.6875rem] break-all"
              >
                {card.childConversationId}
              </code>
            </span>
            <span
              data-testid="subagent-drawer-usage"
              className="font-mono text-[0.6875rem] tabular-nums"
            >
              {usageDetail ?? '暂无用量明细'}
            </span>
          </SheetDescription>
          <SheetClose
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                data-testid="subagent-drawer-close"
                aria-label="关闭"
                className="absolute top-3 right-3"
              />
            }
          >
            <XIcon aria-hidden="true" />
          </SheetClose>
        </SheetHeader>

        <ScrollArea className="min-h-0 flex-1">
          <div className="flex flex-col gap-4 p-4">
            {hasDiff && (
              <section
                data-testid="subagent-drawer-diff"
                className="border-border bg-muted/20 flex flex-col gap-2 rounded-lg border p-3"
              >
                <div className="text-foreground flex items-center gap-1.5 text-xs font-medium">
                  <FileDiffIcon className="size-3.5" aria-hidden="true" />
                  <span>文件改动与 diff 预览</span>
                </div>
                {diffs.changes.length > 0 && (
                  <FileChangeBadges changes={diffs.changes} />
                )}
                {diffs.hunks.map((hunk, idx) => (
                  <div
                    key={`${hunk.path}-${String(idx)}`}
                    className="border-border bg-background overflow-hidden rounded-md border"
                  >
                    <div className="border-border bg-muted/40 border-b px-2.5 py-1 font-mono text-[0.6875rem]">
                      {hunk.path}
                    </div>
                    <pre className="overflow-x-auto p-2 font-mono text-[0.6875rem] leading-relaxed">
                      {hunk.lines.map((line, lineIndex) => (
                        <div
                          key={lineIndex}
                          className={cn(
                            'px-1 whitespace-pre',
                            line.kind === 'add' &&
                              'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
                            line.kind === 'remove' &&
                              'bg-destructive/10 text-destructive',
                          )}
                        >
                          <span aria-hidden="true" className="mr-2 select-none">
                            {line.kind === 'add' ?
                              '+'
                            : line.kind === 'remove' ?
                              '−'
                            : ' '}
                          </span>
                          {line.text}
                        </div>
                      ))}
                    </pre>
                  </div>
                ))}
              </section>
            )}

            <section
              data-testid="subagent-drawer-steps"
              className="flex flex-col gap-3"
            >
              {error !== undefined && (
                <p
                  role="alert"
                  className="border-destructive/70 text-destructive border-l-2 py-0.5 pl-3 text-xs"
                >
                  加载子会话失败：{error}
                </p>
              )}
              {loading && messages.length === 0 ?
                <div className="space-y-2 py-2">
                  <div className="bg-muted h-3.5 w-1/3 animate-pulse rounded-sm" />
                  <div className="bg-muted h-3 w-2/3 animate-pulse rounded-sm" />
                  <div className="bg-muted h-3 w-1/2 animate-pulse rounded-sm" />
                </div>
              : messages.length === 0 ?
                <p className="text-muted-foreground text-xs">
                  {card.summary ?? '暂无子会话执行记录。'}
                </p>
              : messages.map((msg) => (
                  <MessageEntry
                    key={msg.id}
                    message={msg}
                    submittingCallIds={submittingCallIds}
                    locallyExpiredCallIds={locallyExpiredCallIds}
                    turnLive={turnActive && !settledMessageIds.has(msg.id)}
                    waitingCallIds={waitingCallIds}
                    onSubmitApproval={onSubmitApproval}
                    onSubmitAnswer={onSubmitAnswer}
                    conversationId={card.childConversationId}
                  />
                ))
              }
            </section>
          </div>
        </ScrollArea>
      </SheetContent>
    </Sheet>
  );
}

function LiveSubagentDrawer({
  card,
  onClose,
  onRefreshSubagents,
}: {
  card: SubagentCardView;
  onClose: () => void;
  onRefreshSubagents?: () => void;
}) {
  const stream = useSubagentStream(
    card.childConversationId,
    true,
    onRefreshSubagents,
  );
  return (
    <SubagentDrawerBody
      card={card}
      messages={stream.messages}
      loading={stream.loading}
      error={stream.error}
      turnActive={stream.turnActive}
      waitingCallIds={stream.waitingCallIds}
      submittingCallIds={stream.submittingCallIds}
      locallyExpiredCallIds={stream.locallyExpiredCallIds}
      onSubmitApproval={stream.submitApproval}
      onSubmitAnswer={stream.submitAnswer}
      onClose={onClose}
    />
  );
}

export function SubagentDrawer({
  card,
  onClose,
  onRefreshSubagents,
  previewMessages,
}: {
  card: SubagentCardView;
  onClose: () => void;
  onRefreshSubagents?: () => void;
  previewMessages?: readonly RunkoUIMessage[];
}) {
  if (previewMessages !== undefined) {
    return (
      <SubagentDrawerBody
        card={card}
        messages={previewMessages}
        loading={false}
        error={undefined}
        turnActive={false}
        waitingCallIds={EMPTY_CALL_IDS}
        submittingCallIds={EMPTY_CALL_IDS}
        locallyExpiredCallIds={EMPTY_CALL_IDS}
        onSubmitApproval={noopDecision}
        onSubmitAnswer={noopDecision}
        onClose={onClose}
      />
    );
  }
  return (
    <LiveSubagentDrawer
      card={card}
      onClose={onClose}
      onRefreshSubagents={onRefreshSubagents}
    />
  );
}
