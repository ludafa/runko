/**
 * 子代理总览入口与面板（数据直取 `GET /api/chat/conversations/:id/subagents`，不占父模型上下文）。
 * 会话没有任何子代理时不渲染任何 DOM 元素。
 */
import { BotIcon } from 'lucide-react';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { ScrollArea } from '@/components/ui/scroll-area';

import type { LiveSubagentProgress, SubagentSummary } from '../schema';
import {
  buildSubagentOverviewList,
  formatSubagentUsageCompact,
  isActiveSubagentStatus,
} from '../subagents';
import { SubagentStatusBadge } from './subagent-status-badge';

const EMPTY_PROGRESS: ReadonlyMap<string, LiveSubagentProgress> = new Map();

export function SubagentOverviewDialog({
  subagents,
  progressById = EMPTY_PROGRESS,
  lastFetchedProgressOrder = 0,
  onOpen,
  onSelectSubagent,
}: {
  subagents: readonly SubagentSummary[];
  progressById?: ReadonlyMap<string, LiveSubagentProgress>;
  lastFetchedProgressOrder?: number;
  onOpen?: () => void;
  onSelectSubagent?: (childConversationId: string) => void;
}) {
  const [open, setOpen] = useState(false);

  if (subagents.length === 0) {
    return null;
  }

  const items = buildSubagentOverviewList({
    summaries: subagents,
    progressById,
    lastFetchedProgressOrder,
  });
  const hasActive = items.some((item) =>
    isActiveSubagentStatus(item.wireStatus),
  );

  const handleOpenChange = (next: boolean): void => {
    setOpen(next);
    if (next) {
      onOpen?.();
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="subagent-list-trigger"
            className="text-muted-foreground hover:text-foreground shrink-0"
          />
        }
      >
        <span className="relative flex items-center">
          <BotIcon className="size-3.5" aria-hidden="true" />
          {hasActive && (
            <span
              aria-hidden="true"
              className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-sky-500"
            />
          )}
        </span>
        子代理 {String(items.length)}
      </DialogTrigger>

      <DialogContent
        data-testid="subagent-list-panel"
        className="max-h-[80vh] grid-rows-[auto_minmax(0,1fr)] sm:max-w-lg"
      >
        <DialogHeader>
          <DialogTitle>子代理列表</DialogTitle>
          <DialogDescription>
            当前会话派出的全部子代理（共 {String(items.length)}{' '}
            个），点击条目可按需查看子账本详情。
          </DialogDescription>
        </DialogHeader>

        <ScrollArea className="-mr-4 pr-4">
          <div className="flex flex-col gap-2">
            {items.map((item) => {
              const usage = formatSubagentUsageCompact(item.usage);
              return (
                <button
                  key={item.childConversationId}
                  type="button"
                  data-testid="subagent-list-item"
                  data-subagent-id={item.childConversationId}
                  data-subagent-status={item.displayStatus}
                  onClick={() => {
                    setOpen(false);
                    onSelectSubagent?.(item.childConversationId);
                  }}
                  className="border-border bg-card hover:bg-muted/50 focus-visible:ring-ring/50 flex w-full flex-col gap-1 rounded-lg border px-3 py-2 text-left transition-colors outline-none focus-visible:ring-2"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-foreground font-mono text-xs font-medium">
                      {item.agentName}
                    </span>
                    <SubagentStatusBadge status={item.displayStatus} />
                    {usage !== undefined && (
                      <span className="text-muted-foreground ml-auto font-mono text-[0.6875rem] tabular-nums">
                        {usage}
                      </span>
                    )}
                  </div>
                  <span className="text-muted-foreground font-mono text-[0.6875rem] break-all">
                    {item.childConversationId}
                  </span>
                  {item.summary !== undefined && (
                    <p className="text-foreground/85 line-clamp-2 text-xs leading-relaxed">
                      {item.summary}
                    </p>
                  )}
                </button>
              );
            })}
          </div>
        </ScrollArea>
      </DialogContent>
    </Dialog>
  );
}
