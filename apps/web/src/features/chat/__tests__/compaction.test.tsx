import type { RunkoUIMessage } from '@runko/core';
import {
  act,
  cleanup,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CompactionCard,
  formatTokenCount,
} from '../components/compaction-card';
import { MessageLedger } from '../materialize';
import { parseCompactCommand, useChatMessages } from '../use-chat-messages';
import { FakeChatFetch } from './helpers/fake-chat-fetch';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function makeCheckpoint(
  trigger: 'auto' | 'manual' | 'overflow',
  instructions?: string,
): RunkoUIMessage {
  return {
    id: `cp-${trigger}`,
    role: 'user',
    parts: [{ type: 'text', text: '摘要正文：已保留关键结论。' }],
    metadata: {
      compaction: {
        upToMessageId: 'a-1',
        trigger,
        summarizedMessageCount: 6,
        tokensBefore: 168_000,
        tokensAfter: 28_000,
        durationMs: 4_200,
        ...(instructions !== undefined ? { instructions } : {}),
      },
    },
  };
}

describe('parseCompactCommand', () => {
  it('区分裸 /compact、带指令 /compact 与普通文本', () => {
    expect(parseCompactCommand('/compact')).toEqual({});
    expect(parseCompactCommand('  /compact   ')).toEqual({});
    expect(parseCompactCommand('/compact 保留路径')).toEqual({
      instructions: '保留路径',
      continueWith: '保留路径',
    });
    expect(parseCompactCommand('/compaction')).toBeUndefined();
    expect(parseCompactCommand('please /compact')).toBeUndefined();
  });
});

describe('formatTokenCount', () => {
  it('正确格式化整数与 k 单位', () => {
    expect(formatTokenCount(850)).toBe('850');
    expect(formatTokenCount(168_000)).toBe('168k');
    expect(formatTokenCount(4_200)).toBe('4.2k');
  });
});

describe('CompactionCard', () => {
  it('渲染 auto/manual/overflow 标签并支持折叠展开指令与摘要', async () => {
    const auto = makeCheckpoint('auto');
    const overflow = makeCheckpoint('overflow');
    const manual = makeCheckpoint('manual', '保留 oauth 结论');
    const autoMeta = auto.metadata?.compaction;
    const overflowMeta = overflow.metadata?.compaction;
    const manualMeta = manual.metadata?.compaction;
    if (
      autoMeta === undefined ||
      overflowMeta === undefined ||
      manualMeta === undefined
    ) {
      throw new Error('expected compaction metadata');
    }

    const { rerender } = render(
      <CompactionCard message={auto} compaction={autoMeta} />,
    );
    expect(screen.getByText('已自动压缩上下文')).toBeTruthy();

    rerender(<CompactionCard message={overflow} compaction={overflowMeta} />);
    expect(screen.getByText('已触发溢出兜底压缩')).toBeTruthy();

    rerender(<CompactionCard message={manual} compaction={manualMeta} />);
    const trigger = screen.getByRole('button', { name: /已手动压缩上下文/ });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    const user = userEvent.setup();
    await user.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(await screen.findByText('压缩指令：保留 oauth 结论')).toBeTruthy();
    expect(await screen.findByText('摘要正文：已保留关键结论。')).toBeTruthy();
  });
});

describe('MessageLedger checkpoint guard', () => {
  it('metadata.compaction 检查点不会触发 onUserMessage 误弹乐观回显', () => {
    const onUserMessage = vi.fn();
    const ledger = new MessageLedger(() => undefined, undefined, onUserMessage);

    ledger.applyFrame({ seq: 1, message: makeCheckpoint('manual') });
    expect(onUserMessage).not.toHaveBeenCalled();

    ledger.applyFrame({
      seq: 2,
      message: {
        id: 'u1',
        role: 'user',
        parts: [{ type: 'text', text: 'hi' }],
      },
    });
    expect(onUserMessage).toHaveBeenCalledTimes(1);
  });
});

describe('useChatMessages compaction integration', () => {
  it('处理 phase 与 status 两种 data-compaction-status 形状、skipped 提示与 409 错误', async () => {
    const fake = new FakeChatFetch();
    const stream = fake.queueStream();
    vi.stubGlobal(
      'fetch',
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input
          : input instanceof URL ? input.toString()
          : input.url;
        if (url.endsWith('/compact')) {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 'skipped',
              reason: 'nothing_to_compact',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return fake.fetch(input, init);
      },
    );

    const { result } = renderHook(() => useChatMessages('sess_c', []));

    act(() => {
      stream.pushFrame({
        chunk: {
          type: 'data-compaction-status',
          id: 'p1',
          transient: true,
          data: {
            compactionId: 'p1',
            phase: 'started',
            trigger: 'auto',
          },
        },
      });
    });
    await waitFor(() => {
      expect(result.current.compacting).toBe(true);
    });

    act(() => {
      stream.pushFrame({
        chunk: {
          type: 'data-compaction-status',
          id: 'p1',
          transient: true,
          data: {
            compactionId: 'p1',
            phase: 'completed',
            trigger: 'auto',
          },
        },
      });
    });
    await waitFor(() => {
      expect(result.current.compacting).toBe(false);
    });

    act(() => {
      result.current.sendMessage('/compact');
    });
    await waitFor(() => {
      expect(result.current.compactionNotice).toBe('暂无可压缩的对话');
    });
    expect(fake.messagePosts).toHaveLength(0);

    stream.close();
  });

  it('409 错误设置包含「稍后再试」的提示', async () => {
    const fake = new FakeChatFetch();
    const stream = fake.queueStream();
    vi.stubGlobal(
      'fetch',
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input
          : input instanceof URL ? input.toString()
          : input.url;
        if (url.endsWith('/compact')) {
          return new Response(JSON.stringify({ error: 'busy' }), {
            status: 409,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return fake.fetch(input, init);
      },
    );

    const { result } = renderHook(() => useChatMessages('sess_c2', []));
    act(() => {
      result.current.sendMessage('/compact 保留重点');
    });
    await waitFor(() => {
      expect(result.current.error).toContain('稍后再试');
    });
    expect(result.current.compacting).toBe(false);
    stream.close();
  });
});
