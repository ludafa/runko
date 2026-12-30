import { Loader2Icon } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { Badge } from '@/components/ui/badge';
import {
  fetchChatConfig,
  fetchConversationMessages,
  fetchConversationSubagents,
  getConversation,
} from '@/features/chat/api';
import { BranchHeader } from '@/features/chat/components/branch-header';
import { MessageComposer } from '@/features/chat/components/message-composer';
import { QueuedMessages } from '@/features/chat/components/queued-messages';
import { SubagentDrawer } from '@/features/chat/components/subagent-drawer';
import { TimelineView } from '@/features/chat/components/timeline-view';
import {
  resolveEffectiveModel,
  setSelectedChatModel,
  setSelectedReasoningEffort,
  toWireReasoningEffort,
  useSelectedChatModel,
  useSelectedReasoningEffort,
} from '@/features/chat/model-selection';
import type {
  ChatConfig,
  ChatReplayFrame,
  Conversation,
  SubagentSummary,
} from '@/features/chat/schema';
import {
  extractSubagentCardsByMessage,
  isActiveSubagentStatus,
} from '@/features/chat/subagents';
import { useChatMessages } from '@/features/chat/use-chat-messages';
import { usePresence } from '@/features/chat/use-presence';
import { ChatLayout } from '@/layouts/chat-layout';

const SUBAGENT_POLL_INTERVAL_MS = 1000;

/** 回放到达前的骨架：直接摆成轨道的样子，历史落位时不会跳版。 */
function HistoryLoadingSkeleton() {
  return (
    <div className="relative flex flex-col gap-4 pl-7">
      <span
        aria-hidden="true"
        className="bg-rail absolute top-1 bottom-1 left-[7px] w-px"
      />
      {[0, 1, 2].map((i) => (
        <div
          key={i}
          className="animate-pulse space-y-2"
          style={{ animationDelay: `${String(i * 80)}ms` }}
        >
          <div className="bg-muted h-3.5 w-1/3 rounded-sm" />
          <div className="bg-muted h-3 w-2/3 rounded-sm" />
        </div>
      ))}
    </div>
  );
}

function ConversationContent({ conversationId }: { conversationId: string }) {
  // [在场](../../../../docs/terms.md)上报（docs/ingress/tech/push-notification.md §5.2）：人正
  // 盯着这条会话时，服务端不推送本会话的通知——卡片已经在眼前了。挂在这里而不是
  // 更内层，是因为它只需要 conversationId，且历史还在加载时人就已经"在看"了。
  usePresence(conversationId);

  const [conversation, setConversation] = useState<Conversation | undefined>(
    undefined,
  );
  const [initialFrames, setInitialFrames] = useState<
    ChatReplayFrame[] | undefined
  >(undefined);
  const [initialSubagents, setInitialSubagents] = useState<
    SubagentSummary[] | undefined
  >(undefined);
  const [loadError, setLoadError] = useState<string | undefined>(undefined);
  const [chatConfig, setChatConfig] = useState<ChatConfig | undefined>(
    undefined,
  );

  useEffect(() => {
    // No need to reset loadError here — the parent mounts this component with
    // `key={conversationId}`, so a conversation change remounts with fresh state.
    const controller = new AbortController();
    Promise.all([
      getConversation(conversationId, controller.signal),
      fetchConversationMessages(conversationId, { signal: controller.signal }),
      fetchConversationSubagents(conversationId, controller.signal).catch(
        () => [],
      ),
    ])
      .then(([sessionDetail, frames, subagentList]) => {
        if (controller.signal.aborted) {
          return;
        }
        setConversation(sessionDetail);
        setInitialFrames(frames);
        setInitialSubagents(subagentList);
      })
      .catch((error: unknown) => {
        // Swallow the abort that fires when this effect is torn down (route
        // change, or React StrictMode's dev double-mount) — it is not a load
        // failure, and letting it set loadError would clobber the successful
        // second mount's state. Mirrors the SSE hook's AbortError handling.
        if (controller.signal.aborted) {
          return;
        }
        setLoadError(error instanceof Error ? error.message : String(error));
      });
    return () => controller.abort();
  }, [conversationId]);

  useEffect(() => {
    // 独立请求、独立兜底：这是服务端全局的能力快照，不是这条会话独有的数据，
    // 拿不到只是不标「演示模型」，不该拖累会话本身的加载。
    const controller = new AbortController();
    fetchChatConfig(controller.signal)
      .then((config) => setChatConfig(config))
      .catch(() => {
        /* 拿不到就不标，见上 */
      });
    return () => controller.abort();
  }, [conversationId]);

  if (loadError !== undefined) {
    return (
      <p className="text-destructive text-sm">加载会话失败：{loadError}</p>
    );
  }

  if (
    conversation === undefined ||
    initialFrames === undefined ||
    initialSubagents === undefined
  ) {
    return <HistoryLoadingSkeleton />;
  }

  return (
    <ConversationTimeline
      conversationId={conversationId}
      conversation={conversation}
      initialFrames={initialFrames}
      initialSubagents={initialSubagents}
      chatConfig={chatConfig}
    />
  );
}

function ConversationTimeline({
  conversationId,
  conversation,
  initialFrames,
  initialSubagents,
  chatConfig,
}: {
  conversationId: string;
  conversation: Conversation;
  initialFrames: ChatReplayFrame[];
  initialSubagents: SubagentSummary[];
  chatConfig: ChatConfig | undefined;
}) {
  const model = chatConfig?.model;
  const availableModels = chatConfig?.availableModels ?? [];
  const preferredModel = useSelectedChatModel();
  const selectedModel = resolveEffectiveModel(
    preferredModel,
    availableModels,
    chatConfig?.defaultModel,
  );
  const reasoningEffortChoice = useSelectedReasoningEffort();
  const wireReasoningEffort = toWireReasoningEffort(reasoningEffortChoice);
  // 队列初值来自会话详情（docs/logic/orchestration/tech/steer-and-queue.md §4.2）——之后由直播流的
  // `QueueFrame` 快照接管，不再读这份初值。
  const chat = useChatMessages(
    conversationId,
    initialFrames,
    conversation.queuedMessages,
    // 「有没有轮在跑」的初值同样来自会话详情——服务端读[起轮标记](../../../../docs/terms.md)
    // 那一列给出的权威答案，不再靠前端猜（见 `use-chat-messages.ts` 的同名参数）。
    conversation.turnInProgress,
  );
  const wasSleeping = conversation.status === 'sleeping';

  const [subagents, setSubagents] =
    useState<SubagentSummary[]>(initialSubagents);
  const [lastFetchedProgressOrder, setLastFetchedProgressOrder] = useState(0);
  const [openSubagentDrawerId, setOpenSubagentDrawerId] = useState<
    string | undefined
  >(undefined);
  const [manualSubagentRefresh, setManualSubagentRefresh] = useState(0);

  const latestProgressOrderRef = useRef(0);
  useEffect(() => {
    let maxOrder = 0;
    for (const entry of chat.subagentProgressById.values()) {
      if (entry.order > maxOrder) {
        maxOrder = entry.order;
      }
    }
    latestProgressOrderRef.current = maxOrder;
  }, [chat.subagentProgressById]);

  const refreshSubagents = useCallback(() => {
    setManualSubagentRefresh((v) => v + 1);
  }, []);

  useEffect(() => {
    if (chat.subagentRefreshVersion === 0 && manualSubagentRefresh === 0) {
      return undefined;
    }
    const controller = new AbortController();
    const orderAtStart = latestProgressOrderRef.current;
    fetchConversationSubagents(conversationId, controller.signal)
      .then((list) => {
        if (controller.signal.aborted) {
          return;
        }
        setSubagents(list);
        setLastFetchedProgressOrder(orderAtStart);
      })
      .catch(() => {
        /* 拿不到子代理列表时保留现有状态 */
      });
    return () => controller.abort();
  }, [conversationId, chat.subagentRefreshVersion, manualSubagentRefresh]);

  const { allCardsById: subagentCardsById } = useMemo(
    () =>
      extractSubagentCardsByMessage({
        messages: chat.messages,
        summaries: subagents,
        progressById: chat.subagentProgressById,
        lastFetchedProgressOrder,
      }),
    [
      chat.messages,
      subagents,
      chat.subagentProgressById,
      lastFetchedProgressOrder,
    ],
  );

  const hasActiveSubagents = useMemo(() => {
    for (const card of subagentCardsById.values()) {
      if (isActiveSubagentStatus(card.wireStatus)) {
        return true;
      }
    }
    return false;
  }, [subagentCardsById]);

  useEffect(() => {
    if (!hasActiveSubagents) {
      return undefined;
    }
    let cancelled = false;
    let inFlight = false;
    let activeController: AbortController | undefined;

    const timer = setInterval(() => {
      if (inFlight || cancelled) {
        return;
      }
      inFlight = true;
      const controller = new AbortController();
      activeController = controller;
      const orderAtStart = latestProgressOrderRef.current;
      fetchConversationSubagents(conversationId, controller.signal)
        .then((list) => {
          if (cancelled || controller.signal.aborted) {
            return;
          }
          setSubagents(list);
          setLastFetchedProgressOrder(orderAtStart);
        })
        .catch(() => {
          /* 轮询失败时保持现有展示，等待下一周期重试或手动刷新 */
        })
        .finally(() => {
          inFlight = false;
          if (activeController === controller) {
            activeController = undefined;
          }
        });
    }, SUBAGENT_POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearInterval(timer);
      activeController?.abort();
    };
  }, [conversationId, hasActiveSubagents]);

  const prevSubagentStatusRef = useRef<
    Map<string, SubagentSummary['status']> | undefined
  >(undefined);
  const { followSubagentResume, waitingSubagentCallIds } = chat;
  const waitingSubagentCount = waitingSubagentCallIds.size;

  useEffect(() => {
    const nextMap = new Map<string, SubagentSummary['status']>();
    let activeCount = 0;
    for (const s of subagents) {
      nextMap.set(s.childConversationId, s.status);
      if (isActiveSubagentStatus(s.status)) {
        activeCount += 1;
      }
    }
    const prevMap = prevSubagentStatusRef.current;
    prevSubagentStatusRef.current = nextMap;
    if (prevMap === undefined) {
      return;
    }
    let prevActiveCount = 0;
    let shouldFollow = false;
    for (const [id, prevStatus] of prevMap.entries()) {
      if (isActiveSubagentStatus(prevStatus)) {
        prevActiveCount += 1;
      }
      const nextStatus = nextMap.get(id);
      if (
        isActiveSubagentStatus(prevStatus) &&
        nextStatus !== undefined &&
        (nextStatus === 'completed' ||
          nextStatus === 'failed' ||
          nextStatus === 'aborted' ||
          nextStatus === 'awaiting-parent')
      ) {
        shouldFollow = true;
      }
    }
    if (prevActiveCount > 0 && activeCount === 0) {
      shouldFollow = true;
    }
    if (shouldFollow && waitingSubagentCount > 0) {
      followSubagentResume();
    }
  }, [subagents, waitingSubagentCount, followSubagentResume]);

  const openSubagentCard =
    openSubagentDrawerId !== undefined ?
      subagentCardsById.get(openSubagentDrawerId)
    : undefined;

  const handleToggleSubagentDrawer = useCallback((childId: string) => {
    setOpenSubagentDrawerId((prev) => (prev === childId ? undefined : childId));
  }, []);

  const showWaitingForSubagent =
    chat.waitingSubagentCallIds.size > 0 ||
    (chat.hasDanglingSubagentWait && chat.waitingCallIds.size === 0) ||
    (hasActiveSubagents &&
      chat.status === 'streaming' &&
      chat.waitingForModel &&
      chat.waitingCallIds.size === 0);
  const showWaitingForYou =
    !showWaitingForSubagent && chat.waitingCallIds.size > 0;

  return (
    // 高度来自 ChatLayout 的 grid（section 是 flex 列），不再写死
    // h-[calc(100vh-8rem)]——那个魔数假设了 header + main 内边距正好 8rem，实际是
    // 8rem+45px，多出来的部分让文档整体可滚动，就成了「双滚动条 + 底部空白」。
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <BranchHeader
        conversation={conversation}
        messages={chat.messages}
        model={model}
        subagents={subagents}
        subagentProgressById={chat.subagentProgressById}
        lastFetchedProgressOrder={lastFetchedProgressOrder}
        onOpenSubagentList={refreshSubagents}
        onSelectSubagent={(childId) => {
          setOpenSubagentDrawerId(childId);
        }}
      />

      {wasSleeping && chat.awaitingFirstEvent && (
        <p className="text-muted-foreground border-border border-l-2 py-0.5 pl-3 text-xs leading-snug">
          正在唤醒沙盒，分支代码会原样还原。
        </p>
      )}

      {showWaitingForSubagent && (
        <div
          className="text-foreground border-border flex items-center gap-2 border-l-2 py-0.5 pl-3 text-xs leading-snug"
          data-testid="waiting-for-subagent"
        >
          <Badge variant="secondary" data-testid="waiting-for-subagent-badge">
            <Loader2Icon className="size-3 animate-spin" aria-hidden="true" />
            等待子代理完成
          </Badge>
          <span className="text-muted-foreground">
            子代理正在处理中，完成后会自动继续。
          </span>
        </div>
      )}

      {/* [挂起](../../../../docs/terms.md)：卡片在时间线里，可能已经滚出视野——顶部说一声
          （docs/ingress/tech/chat-webapp.md §6.2）。 */}
      {showWaitingForYou && (
        <p
          className="text-foreground border-border border-l-2 py-0.5 pl-3 text-xs leading-snug"
          data-testid="waiting-for-you"
        >
          有 {chat.waitingCallIds.size} 处在等你答复，答完会从停下的地方接着跑。
        </p>
      )}

      {chat.status === 'error' && chat.error !== undefined && (
        <p className="border-destructive/70 text-destructive border-l-2 py-0.5 pl-3 text-xs leading-snug">
          直播中断：{chat.error} · 已补齐断线期间产生的事件
        </p>
      )}

      {chat.status !== 'error' && chat.error !== undefined && (
        <p
          role="alert"
          className="border-destructive/70 text-destructive border-l-2 py-0.5 pl-3 text-xs leading-snug"
        >
          {chat.error}
        </p>
      )}

      {chat.compactionNotice !== undefined && (
        <p
          role="status"
          data-testid="compaction-notice"
          className="text-muted-foreground border-border border-l-2 py-0.5 pl-3 text-xs leading-snug"
        >
          {chat.compactionNotice}
        </p>
      )}

      {/* flex flex-col is load-bearing: TimelineView's StickToBottom sizes
          itself with flex-1, which only constrains its height inside a flex
          parent. A plain block wrapper here let the scroller grow to full
          content height and overflow onto the composer (verified box model:
          scroller 2891px inside a 314px wrapper). */}
      <div className="flex min-h-0 flex-1 flex-col">
        <TimelineView
          messages={chat.messages}
          pendingUserEchoes={chat.pendingUserEchoes}
          submittingCallIds={chat.submittingCallIds}
          locallyExpiredCallIds={chat.locallyExpiredCallIds}
          // 轮一结束，还挂着的审批/提问卡片就已经失效了（服务端的等人项被结掉了；挂起在等的除外，见 `waitingCallIds`）
          // ——界面立刻如实画成「已失效」，而不是等用户点下去吃 404 才翻。
          turnInProgress={chat.status === 'streaming'}
          waitingCallIds={chat.waitingCallIds}
          waitingSubagentCallIds={chat.waitingSubagentCallIds}
          subagents={subagents}
          subagentProgressById={chat.subagentProgressById}
          lastFetchedProgressOrder={lastFetchedProgressOrder}
          openSubagentDrawerId={openSubagentDrawerId}
          onToggleSubagentDrawer={handleToggleSubagentDrawer}
          onRefreshSubagents={refreshSubagents}
          // 消息发出到这一轮第一帧到达之间（起轮装配，冷启动可达数十秒），AI 侧摆一个
          // 「正在准备…」占位——否则用户只看到自己那条消息孤零零地挂着。
          awaitingFirstEvent={chat.awaitingFirstEvent}
          waitingForModel={chat.waitingForModel}
          compacting={chat.compacting}
          onSubmitApproval={chat.submitApproval}
          onSubmitAnswer={chat.submitAnswer}
          conversationId={conversationId}
        />
      </div>

      {openSubagentCard !== undefined && (
        <SubagentDrawer
          card={openSubagentCard}
          onClose={() => {
            setOpenSubagentDrawerId(undefined);
          }}
          onRefreshSubagents={refreshSubagents}
        />
      )}

      {/* 待发区与 composer 是同一件事的两个阶段——贴在一起，不留缝。 */}
      <div className="flex flex-col">
        <QueuedMessages
          messages={chat.queuedMessages}
          onRemove={chat.removeQueuedMessage}
          onPromote={chat.promoteQueuedMessage}
          onClear={chat.clearQueue}
          streaming={chat.status === 'streaming'}
        />
        <MessageComposer
          onSend={(text, intent) => {
            chat.sendMessage(text, intent, selectedModel, wireReasoningEffort);
          }}
          onStop={chat.stopTurn}
          stopping={chat.stopping}
          streaming={chat.status === 'streaming'}
          skills={conversation.availableSkills}
          availableModels={availableModels}
          selectedModel={selectedModel}
          onSelectModel={setSelectedChatModel}
          reasoningEffort={reasoningEffortChoice}
          onSelectReasoningEffort={setSelectedReasoningEffort}
        />
      </div>
    </div>
  );
}

export function ConversationPage({
  conversationId,
}: {
  conversationId: string;
}) {
  return (
    <ChatLayout activeSessionId={conversationId}>
      {/* `key` forces a fresh mount per conversation — resets conversation/history/error state without an
          effect synchronously calling setState to clear it first (see file header). */}
      <ConversationContent
        key={conversationId}
        conversationId={conversationId}
      />
    </ChatLayout>
  );
}
