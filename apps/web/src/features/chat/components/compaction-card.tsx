/**
 * 上下文压缩检查点分隔卡片：渲染携带 `metadata.compaction` 的 `RunkoUIMessage`，
 * 默认折叠展示触发原因、摘要消息条数、token 变化与耗时，展开可查看可选压缩指令与完整摘要正文。
 */
import type { CompactionMetadata, RunkoUIMessage } from '@runko/core';
import { ChevronRightIcon, Minimize2Icon } from 'lucide-react';
import { useState } from 'react';

import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { cn } from '@/lib/utils';

import { formatDuration } from '../timeline';

const TRIGGER_LABELS: Record<CompactionMetadata['trigger'], string> = {
  auto: '已自动压缩上下文',
  manual: '已手动压缩上下文',
  overflow: '已触发溢出兜底压缩',
};

export function formatTokenCount(tokens: number): string {
  if (tokens < 1000) {
    return String(Math.round(tokens));
  }
  const roundedTenths = Math.round(tokens / 100);
  if (roundedTenths % 10 === 0) {
    return `${String(Math.round(roundedTenths / 10))}k`;
  }
  return `${(roundedTenths / 10).toFixed(1)}k`;
}

export function CompactionCard({
  message,
  compaction,
}: {
  message: RunkoUIMessage;
  compaction: CompactionMetadata;
}) {
  const [open, setOpen] = useState(false);
  const summaryText = message.parts
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n');

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      data-testid="compaction-card"
      className="border-border bg-muted/30 my-2 rounded-md border text-xs"
    >
      <CollapsibleTrigger className="text-muted-foreground hover:text-foreground flex w-full cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 text-left transition-colors">
        <ChevronRightIcon
          aria-hidden="true"
          className={cn(
            'size-3.5 shrink-0 transition-transform',
            open && 'rotate-90',
          )}
        />
        <Minimize2Icon aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="text-foreground font-medium">
          {TRIGGER_LABELS[compaction.trigger]}
        </span>
        <span aria-hidden="true">·</span>
        <span>{String(compaction.summarizedMessageCount)} 条消息</span>
        <span aria-hidden="true">·</span>
        <span className="font-mono">
          {formatTokenCount(compaction.tokensBefore)} → ~
          {formatTokenCount(compaction.tokensAfter)} tokens
        </span>
        <span aria-hidden="true">·</span>
        <span className="font-mono">
          {formatDuration(compaction.durationMs)}
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent className="border-border space-y-2 border-t px-3 py-2.5">
        {compaction.instructions !== undefined &&
          compaction.instructions.length > 0 && (
            <p className="text-muted-foreground text-xs">
              压缩指令：{compaction.instructions}
            </p>
          )}
        <div className="text-foreground/90 max-h-96 overflow-y-auto leading-relaxed whitespace-pre-wrap">
          {summaryText}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
