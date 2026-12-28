/**
 * 子代理状态徽标（卡片、抽屉与总览列表共用），沿用 `tool-call-card.tsx` 的图标与语义色阶。
 */
import {
  CheckCircleIcon,
  CircleSlashIcon,
  HourglassIcon,
  Loader2Icon,
  MessageSquareWarningIcon,
  XCircleIcon,
} from 'lucide-react';
import type { ReactNode } from 'react';

import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';

import type { SubagentDisplayStatus } from '../subagents';
import { SUBAGENT_STATUS_LABEL } from '../subagents';

const STATUS_ICON: Record<SubagentDisplayStatus, ReactNode> = {
  running: (
    <Loader2Icon
      className="size-3 animate-spin text-sky-600 dark:text-sky-400"
      aria-hidden="true"
    />
  ),
  'awaiting-human': (
    <HourglassIcon
      className="size-3 text-amber-600 dark:text-amber-400"
      aria-hidden="true"
    />
  ),
  'awaiting-parent': (
    <MessageSquareWarningIcon
      className="size-3 text-amber-600 dark:text-amber-400"
      aria-hidden="true"
    />
  ),
  completed: (
    <CheckCircleIcon
      className="size-3 text-emerald-600 dark:text-emerald-400"
      aria-hidden="true"
    />
  ),
  stopped: (
    <CircleSlashIcon
      className="text-muted-foreground size-3"
      aria-hidden="true"
    />
  ),
  failed: (
    <XCircleIcon className="text-destructive size-3" aria-hidden="true" />
  ),
};

const STATUS_BADGE_CLASS: Record<SubagentDisplayStatus, string> = {
  running: 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300',
  'awaiting-human':
    'border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300',
  'awaiting-parent':
    'border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300',
  completed:
    'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  stopped: 'border-border bg-secondary text-muted-foreground',
  failed: 'border-destructive/30 bg-destructive/10 text-destructive',
};

export function SubagentStatusBadge({
  status,
  testId,
  className,
}: {
  status: SubagentDisplayStatus;
  testId?: string;
  className?: string;
}) {
  return (
    <Badge
      variant="outline"
      data-testid={testId}
      className={cn(
        'shrink-0 font-normal',
        STATUS_BADGE_CLASS[status],
        className,
      )}
    >
      {STATUS_ICON[status]}
      {SUBAGENT_STATUS_LABEL[status]}
    </Badge>
  );
}
