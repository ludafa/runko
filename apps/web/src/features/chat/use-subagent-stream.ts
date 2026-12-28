/**
 * 按需拉取并订阅单个子会话的账本与直播流（抽屉打开或子会话处于 `awaiting-human` 时才启用）。
 *
 * 复用既有的 `fetchConversationMessages`、`streamConversationTail` / WS、`MessageLedger`
 * 以及 `postApprovalDecision` / `postQuestionAnswer`（提交目标直发 `childConversationId`）。
 */
import type { RunkoUIMessage } from '@runko/core';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  ChatApiError,
  fetchConversationMessages,
  postApprovalDecision,
  postQuestionAnswer,
  streamConversationTail,
} from './api';
import { MessageLedger } from './materialize';
import type { ChatReplayFrame } from './schema';
import {
  frameSeq,
  isQueueFrame,
  isReconnectFrame,
  isTurnStateFrame,
} from './schema';
import { findWaitingCallIds } from './timeline';
import { useChatTransport } from './transport';
import { streamConversationTailWs } from './ws';

export interface UseSubagentStreamResult {
  messages: RunkoUIMessage[];
  loading: boolean;
  error: string | undefined;
  turnActive: boolean;
  waitingCallIds: ReadonlySet<string>;
  submittingCallIds: ReadonlySet<string>;
  locallyExpiredCallIds: ReadonlySet<string>;
  submitApproval: (
    callId: string,
    behavior: 'allow' | 'allow-session' | 'deny',
  ) => void;
  submitAnswer: (callId: string, answer: string) => void;
}

function describeError(error: unknown): string {
  if (error instanceof ChatApiError) {
    return error.message;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

interface ChildStreamSnapshot {
  key: string;
  messages: RunkoUIMessage[];
  loading: boolean;
  error: string | undefined;
  turnActive: boolean;
}

export function useSubagentStream(
  childConversationId: string | undefined,
  enabled: boolean,
  onSettled?: () => void,
): UseSubagentStreamResult {
  const transport = useChatTransport();
  const activeKey =
    enabled && childConversationId !== undefined ?
      `${childConversationId}:${transport}`
    : undefined;
  const [snapshot, setSnapshot] = useState<ChildStreamSnapshot>({
    key: '',
    messages: [],
    loading: false,
    error: undefined,
    turnActive: false,
  });
  const [submittingCallIds, setSubmittingCallIds] = useState<
    ReadonlySet<string>
  >(new Set());
  const [locallyExpiredCallIds, setLocallyExpiredCallIds] = useState<
    ReadonlySet<string>
  >(new Set());

  const onSettledRef = useRef(onSettled);
  const openTailRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    onSettledRef.current = onSettled;
  });

  useEffect(() => {
    if (
      activeKey === undefined ||
      !enabled ||
      childConversationId === undefined
    ) {
      openTailRef.current = () => undefined;
      return undefined;
    }

    const controller = new AbortController();
    let tailController: AbortController | undefined;
    let closed = false;
    const seenSeqs = new Set<number>();
    let lastSeq = 0;

    const patchSnapshot = (
      updater: (prev: ChildStreamSnapshot) => ChildStreamSnapshot,
    ): void => {
      if (closed) {
        return;
      }
      setSnapshot((prev) => {
        const base: ChildStreamSnapshot =
          prev.key === activeKey ?
            prev
          : {
              key: activeKey,
              messages: [],
              loading: true,
              error: undefined,
              turnActive: false,
            };
        return updater(base);
      });
    };

    const ledger = new MessageLedger(
      (nextMessages) => {
        patchSnapshot((prev) => ({
          ...prev,
          messages: nextMessages,
          loading: false,
        }));
      },
      (metadata) => {
        if (closed) {
          return;
        }
        if (metadata.status === 'handed-over') {
          if ((metadata.handedOver?.callIds.length ?? 0) === 0) {
            ledger.replaceDraft();
          }
          patchSnapshot((prev) => ({ ...prev, turnActive: true }));
          return;
        }
        patchSnapshot((prev) => ({ ...prev, turnActive: false }));
        onSettledRef.current?.();
      },
    );

    const handleFrame = (frame: ChatReplayFrame): void => {
      if (isQueueFrame(frame) || isReconnectFrame(frame)) {
        return;
      }
      if (isTurnStateFrame(frame)) {
        patchSnapshot((prev) => ({ ...prev, turnActive: frame.turnActive }));
        return;
      }
      const seq = frameSeq(frame);
      if (seq !== undefined) {
        if (seenSeqs.has(seq)) {
          return;
        }
        seenSeqs.add(seq);
        lastSeq = Math.max(lastSeq, seq);
      }
      ledger.applyFrame(frame);
    };

    const openTail = (): void => {
      if (closed) {
        return;
      }
      tailController?.abort();
      const nextTail = new AbortController();
      tailController = nextTail;
      const streamer =
        transport === 'ws' ? streamConversationTailWs : streamConversationTail;
      streamer(
        childConversationId,
        lastSeq,
        { onFrame: handleFrame },
        nextTail.signal,
      ).catch((tailError: unknown) => {
        if (closed || nextTail.signal.aborted || isAbortError(tailError)) {
          return;
        }
        patchSnapshot((prev) => ({
          ...prev,
          error: describeError(tailError),
        }));
      });
    };
    openTailRef.current = openTail;

    fetchConversationMessages(childConversationId, {
      signal: controller.signal,
    })
      .then((frames) => {
        if (closed) {
          return;
        }
        for (const frame of frames) {
          handleFrame(frame);
        }
        patchSnapshot((prev) => ({ ...prev, loading: false }));
        openTail();
      })
      .catch((loadError: unknown) => {
        if (closed || isAbortError(loadError)) {
          return;
        }
        patchSnapshot((prev) => ({
          ...prev,
          loading: false,
          error: describeError(loadError),
        }));
      });

    return () => {
      closed = true;
      openTailRef.current = () => undefined;
      controller.abort();
      tailController?.abort();
    };
  }, [activeKey, childConversationId, enabled, transport]);

  const currentMessages = useMemo(
    () =>
      activeKey !== undefined && snapshot.key === activeKey ?
        snapshot.messages
      : [],
    [activeKey, snapshot.key, snapshot.messages],
  );
  const currentLoading =
    activeKey !== undefined && (snapshot.key !== activeKey || snapshot.loading);
  const currentError =
    activeKey !== undefined && snapshot.key === activeKey ?
      snapshot.error
    : undefined;
  const currentTurnActive =
    activeKey !== undefined && snapshot.key === activeKey ?
      snapshot.turnActive
    : false;

  const waitingCallIds = useMemo(
    () => findWaitingCallIds(currentMessages),
    [currentMessages],
  );

  const markSubmitting = useCallback((callId: string) => {
    setSubmittingCallIds((prev) => new Set(prev).add(callId));
  }, []);

  const clearSubmitting = useCallback((callId: string) => {
    setSubmittingCallIds((prev) => {
      if (!prev.has(callId)) {
        return prev;
      }
      const next = new Set(prev);
      next.delete(callId);
      return next;
    });
  }, []);

  const submitDecision = useCallback(
    (callId: string, request: () => Promise<void>) => {
      if (submittingCallIds.has(callId)) {
        return;
      }
      markSubmitting(callId);
      request()
        .then(
          () => {
            openTailRef.current();
            onSettledRef.current?.();
          },
          (requestError: unknown) => {
            if (
              requestError instanceof ChatApiError &&
              requestError.status === 404
            ) {
              setLocallyExpiredCallIds((prev) => new Set(prev).add(callId));
              onSettledRef.current?.();
              return;
            }
            if (activeKey !== undefined) {
              setSnapshot((prev) =>
                prev.key === activeKey ?
                  { ...prev, error: describeError(requestError) }
                : prev,
              );
            }
          },
        )
        .finally(() => {
          clearSubmitting(callId);
        });
    },
    [activeKey, submittingCallIds, markSubmitting, clearSubmitting],
  );

  const submitApproval = useCallback(
    (callId: string, behavior: 'allow' | 'allow-session' | 'deny') => {
      if (childConversationId === undefined) {
        return;
      }
      submitDecision(callId, () =>
        postApprovalDecision(childConversationId, callId, { behavior }),
      );
    },
    [childConversationId, submitDecision],
  );

  const submitAnswer = useCallback(
    (callId: string, answer: string) => {
      if (childConversationId === undefined) {
        return;
      }
      const trimmed = answer.trim();
      if (trimmed.length === 0) {
        return;
      }
      submitDecision(callId, () =>
        postQuestionAnswer(childConversationId, callId, trimmed),
      );
    },
    [childConversationId, submitDecision],
  );

  return useMemo(
    () => ({
      messages: currentMessages,
      loading: currentLoading,
      error: currentError,
      turnActive: currentTurnActive,
      waitingCallIds,
      submittingCallIds,
      locallyExpiredCallIds,
      submitApproval,
      submitAnswer,
    }),
    [
      currentMessages,
      currentLoading,
      currentError,
      currentTurnActive,
      waitingCallIds,
      submittingCallIds,
      locallyExpiredCallIds,
      submitApproval,
      submitAnswer,
    ],
  );
}
