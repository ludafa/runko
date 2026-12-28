/**
 * 界面语言工作台的页面本体（路由见 `routes/design.tsx`）。
 *
 * 刻意**不**复用 `ConversationPage`：那条路径要连服务端、要登录态、要真沙盒。
 * 这里只组装同一批展示组件 + 固定假数据，保证「看到的就是组件本身长什么样」。
 */
import { Loader2Icon } from 'lucide-react';
import { useMemo, useState } from 'react';

import { ThemeToggle } from '@/components/theme-toggle';
import { Badge } from '@/components/ui/badge';
import {
  Sidebar,
  SidebarContent,
  SidebarInset,
  SidebarProvider,
} from '@/components/ui/sidebar';
import { BranchHeader } from '@/features/chat/components/branch-header';
import { SessionList } from '@/features/chat/components/conversation-list';
import { MessageComposer } from '@/features/chat/components/message-composer';
import { QueuedMessages } from '@/features/chat/components/queued-messages';
import { SubagentDrawer } from '@/features/chat/components/subagent-drawer';
import { TimelineView } from '@/features/chat/components/timeline-view';
import {
  previewConversations,
  previewFailedMessages,
  previewMessages,
  previewPendingEchoes,
  previewQueue,
  previewShutdownInterruptedMessages,
  previewSkills,
  previewStoppedMessages,
  previewSubagentChildMessagesById,
  previewSubagentMessages,
  previewSubagentProgress,
  previewSubagents,
} from '@/features/chat/fixtures/design-preview-data';
import { extractSubagentCardsByMessage } from '@/features/chat/subagents';
import {
  HeaderLeadingSlot,
  HeaderSidebarTrigger,
  useHeaderLeadingSlot,
} from '@/layouts/app-layout';

/** 设计预览用的服务端能力：三档沙盒都摆出来，好看清每一档的样子。 */
const PREVIEW_CHAT_CONFIG = {
  providers: ['vercel' as const, 'e2b' as const, 'local' as const],
  defaultProvider: 'local' as const,
  model: 'demo' as const,
};

function noop(): void {
  /* 工作台里所有交互都是空转——这里只看样子 */
}

export function DesignPreviewPage() {
  const active = previewConversations[0];
  const [headerSlot, setHeaderSlot] = useHeaderLeadingSlot();
  const [openSubagentDrawerId, setOpenSubagentDrawerId] = useState<
    string | undefined
  >(undefined);

  const allMessages = useMemo(
    () => [
      ...previewMessages,
      ...previewFailedMessages,
      ...previewStoppedMessages,
      ...previewShutdownInterruptedMessages,
      ...previewSubagentMessages,
    ],
    [],
  );

  const { allCardsById } = useMemo(
    () =>
      extractSubagentCardsByMessage({
        messages: allMessages,
        summaries: previewSubagents,
        progressById: previewSubagentProgress,
        lastFetchedProgressOrder: 0,
      }),
    [allMessages],
  );

  const openSubagentCard =
    openSubagentDrawerId !== undefined ?
      allCardsById.get(openSubagentDrawerId)
    : undefined;

  return (
    <div className="bg-background text-foreground flex h-screen flex-col overflow-hidden">
      <header className="bg-background/80 z-20 shrink-0 border-b backdrop-blur-xl">
        <div className="flex items-center justify-between gap-2 px-4 py-3 sm:px-6">
          {/* 与 AppLayout 同构：槽位 + logo 同属左端一组（见 app-layout.tsx） */}
          <div className="flex items-center gap-2">
            <div
              ref={setHeaderSlot}
              className="flex items-center empty:hidden"
            />
            <span className="flex items-baseline gap-1.5 font-mono text-sm">
              <span className="font-medium">runko</span>
              <span className="text-muted-foreground/50">/</span>
              <span className="text-muted-foreground">design</span>
            </span>
          </div>
          <ThemeToggle />
        </div>
      </header>

      <main className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        {/* 外壳与 ChatLayout 保持同构（可收侧栏 + 满宽会话区），否则这个工作台就
            照不出真实页面的布局了——它的用途正是「对着它迭代」。 */}
        <HeaderLeadingSlot value={headerSlot}>
          <SidebarProvider className="relative !min-h-full min-h-0 flex-1 overflow-hidden">
            <Sidebar collapsible="offcanvas" className="absolute h-full">
              <SidebarContent className="p-2">
                <SessionList
                  conversations={previewConversations}
                  activeSessionId={active.id}
                  onCreate={noop}
                  pendingTitle={undefined}
                  chatConfig={PREVIEW_CHAT_CONFIG}
                />
              </SidebarContent>
            </Sidebar>

            <HeaderSidebarTrigger />

            <SidebarInset className="min-h-0 min-w-0 overflow-hidden px-4 py-3 sm:px-6">
              <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
                <BranchHeader
                  conversation={active}
                  messages={allMessages}
                  subagents={previewSubagents}
                  subagentProgressById={previewSubagentProgress}
                  lastFetchedProgressOrder={0}
                  onSelectSubagent={(childId) => {
                    setOpenSubagentDrawerId(childId);
                  }}
                />

                <div
                  className="text-foreground border-border flex items-center gap-2 border-l-2 py-0.5 pl-3 text-xs leading-snug"
                  data-testid="waiting-for-subagent"
                >
                  <Badge
                    variant="secondary"
                    data-testid="waiting-for-subagent-badge"
                  >
                    <Loader2Icon
                      className="size-3 animate-spin"
                      aria-hidden="true"
                    />
                    等待子代理完成
                  </Badge>
                  <span className="text-muted-foreground">
                    子代理正在处理中，完成后会自动继续。
                  </span>
                </div>

                <div className="flex min-h-0 flex-1 flex-col">
                  <TimelineView
                    messages={allMessages}
                    pendingUserEchoes={previewPendingEchoes}
                    subagents={previewSubagents}
                    subagentProgressById={previewSubagentProgress}
                    lastFetchedProgressOrder={0}
                    openSubagentDrawerId={openSubagentDrawerId}
                    onToggleSubagentDrawer={(childId) => {
                      setOpenSubagentDrawerId((prev) =>
                        prev === childId ? undefined : childId,
                      );
                    }}
                    previewApprovalMessagesById={
                      previewSubagentChildMessagesById
                    }
                    // 「已发出、第一帧还没到」那一档也摆进工作台——这个页面的职责就是
                    // 「每一档界面状态都在同一屏」，新增一档不挂上去等于让它失效。
                    awaitingFirstEvent
                    conversationId={active.id}
                  />
                </div>

                {openSubagentCard !== undefined && (
                  <SubagentDrawer
                    card={openSubagentCard}
                    onClose={() => {
                      setOpenSubagentDrawerId(undefined);
                    }}
                    previewMessages={
                      previewSubagentChildMessagesById.get(
                        openSubagentCard.childConversationId,
                      ) ?? []
                    }
                  />
                )}

                <div className="flex flex-col">
                  <QueuedMessages
                    messages={previewQueue}
                    onRemove={noop}
                    onPromote={noop}
                    onClear={noop}
                    streaming
                  />
                  <MessageComposer
                    onSend={noop}
                    onStop={noop}
                    streaming
                    skills={previewSkills}
                  />
                </div>
              </div>
            </SidebarInset>
          </SidebarProvider>
        </HeaderLeadingSlot>
      </main>
    </div>
  );
}
