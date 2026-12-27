/**
 * 上下文压缩（compaction）前端黑盒端到端验收测试。
 *
 * 依据：
 * - docs/logic/engine/features/compaction.md（§2、§5、§7）
 * - docs/terms.md（§七 上下文压缩）
 * - 公开入口：ConversationPage（@/pages/conversation）
 * - 公开 HTTP / SSE 契约：/api/chat/conversations/:id/*
 *
 * 严格黑盒：不导入任何内部业务组件/store，仅通过 fetch 拦截标准 HTTP/SSE 接口
 * 并以用户可见语义（role / text）定位元素。
 */
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConversationPage } from '@/pages/conversation';

const CONVERSATION_ID = 'conv-compaction-e2e';

function renderConversationPage() {
  const rootRoute = createRootRoute({
    component: () => <ConversationPage conversationId={CONVERSATION_ID} />,
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({
      initialEntries: [`/chat/${CONVERSATION_ID}`],
    }),
  });
  return render(<RouterProvider router={router} />);
}

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly bodyText: string;
}

interface ControlledSseStream {
  readonly response: Response;
  push(event: string, data: unknown): void;
  close(): void;
}

function createControlledSseStream(): ControlledSseStream {
  const encoder = new TextEncoder();
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
    },
    cancel() {
      closed = true;
    },
  });

  return {
    response: new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }),
    push(event: string, data: unknown): void {
      if (closed || controllerRef === undefined) {
        return;
      }
      controllerRef.enqueue(
        encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
      );
    },
    close(): void {
      if (closed || controllerRef === undefined) {
        return;
      }
      closed = true;
      controllerRef.close();
    },
  };
}

function staticSseResponse(
  events: ReadonlyArray<{ event: string; data: unknown }>,
): Response {
  const body = events
    .map(
      (item) => `event: ${item.event}\ndata: ${JSON.stringify(item.data)}\n\n`,
    )
    .join('');
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function conversationDto(overrides: Record<string, unknown> = {}) {
  return {
    id: CONVERSATION_ID,
    title: '压缩验收会话',
    repo: null,
    branchName: null,
    sandboxName: 'local-sandbox',
    provider: 'local',
    status: 'active',
    lastActiveAt: '2026-12-27T05:00:00.000Z',
    queuedMessages: [],
    availableSkills: [],
    turnInProgress: false,
    pendingDecisions: 0,
    createdAt: '2026-12-27T05:00:00.000Z',
    ...overrides,
  };
}

function userMessageFrame(seq: number, id: string, text: string) {
  return {
    seq,
    message: {
      id,
      role: 'user',
      parts: [{ type: 'text', text }],
    },
  };
}

function assistantMessageFrame(seq: number, id: string, text: string) {
  return {
    seq,
    message: {
      id,
      role: 'assistant',
      parts: [{ type: 'text', text, state: 'done' }],
      metadata: { status: 'completed', turn: seq },
    },
  };
}

function compactionCheckpointFrame(
  seq: number,
  id: string,
  opts: {
    trigger: 'auto' | 'manual' | 'overflow';
    upToMessageId: string;
    summary: string;
    tokensBefore: number;
    tokensAfter: number;
    summarizedMessageCount: number;
    durationMs: number;
    instructions?: string;
  },
) {
  return {
    seq,
    message: {
      id,
      role: 'user',
      parts: [{ type: 'text', text: opts.summary }],
      metadata: {
        compaction: {
          trigger: opts.trigger,
          upToMessageId: opts.upToMessageId,
          summary: opts.summary,
          tokensBefore: opts.tokensBefore,
          tokensAfter: opts.tokensAfter,
          summarizedMessageCount: opts.summarizedMessageCount,
          durationMs: opts.durationMs,
          ...(opts.instructions !== undefined ?
            { instructions: opts.instructions }
          : {}),
        },
      },
    },
  };
}

function extractUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return input.url;
}

function extractBodyText(init: RequestInit | undefined): string {
  if (typeof init?.body === 'string') {
    return init.body;
  }
  return '';
}

function parseJsonRecord(text: string): Record<string, unknown> {
  if (text.length === 0) {
    return {};
  }
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {};
  }
  const record: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    record[key] = value;
  }
  return record;
}

function installFetchRouter(opts: {
  initialFrames: unknown[];
  turnInProgress?: boolean;
  onStream?: (url: string) => Response;
  onCompact?: (body: Record<string, unknown>) => Promise<Response> | Response;
  onAbort?: () => Promise<Response> | Response;
  onPostMessage?: (
    body: Record<string, unknown>,
  ) => Promise<Response> | Response;
}) {
  const requests: RecordedRequest[] = [];
  let frames = [...opts.initialFrames];
  let turnInProgress = opts.turnInProgress ?? false;

  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = extractUrl(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const bodyText = extractBodyText(init);
      requests.push({ method, url, bodyText });

      const pathname = new URL(url, 'http://localhost').pathname;

      if (method === 'GET' && pathname === '/api/chat/config') {
        return jsonResponse({
          providers: ['local'],
          defaultProvider: 'local',
          model: 'demo',
          clusterConsole: false,
        });
      }

      if (method === 'GET' && pathname === '/api/push/config') {
        return jsonResponse({ enabled: false, publicKey: null });
      }

      if (
        method === 'POST' &&
        pathname === `/api/chat/conversations/${CONVERSATION_ID}/presence`
      ) {
        return jsonResponse({ ok: true });
      }

      if (method === 'GET' && pathname === '/api/chat/conversations') {
        return jsonResponse([conversationDto({ turnInProgress })]);
      }

      if (
        method === 'GET' &&
        pathname === `/api/chat/conversations/${CONVERSATION_ID}`
      ) {
        return jsonResponse(conversationDto({ turnInProgress }));
      }

      if (
        method === 'GET' &&
        pathname === `/api/chat/conversations/${CONVERSATION_ID}/messages`
      ) {
        return jsonResponse({ frames });
      }

      if (
        method === 'GET' &&
        pathname === `/api/chat/conversations/${CONVERSATION_ID}/stream`
      ) {
        if (opts.onStream !== undefined) {
          return opts.onStream(url);
        }
        return staticSseResponse([
          ...frames.map((frame) => ({ event: 'message', data: frame })),
          { event: 'queue', data: { queue: [] } },
          { event: 'turn-state', data: { turnActive: turnInProgress } },
        ]);
      }

      if (
        method === 'POST' &&
        pathname === `/api/chat/conversations/${CONVERSATION_ID}/compact`
      ) {
        if (opts.onCompact !== undefined) {
          return opts.onCompact(parseJsonRecord(bodyText));
        }
        return jsonResponse({ error: 'Not implemented' }, 404);
      }

      if (
        method === 'POST' &&
        pathname === `/api/chat/conversations/${CONVERSATION_ID}/abort`
      ) {
        if (opts.onAbort !== undefined) {
          return opts.onAbort();
        }
        return jsonResponse({ ok: true, queue: [] });
      }

      if (
        method === 'POST' &&
        pathname === `/api/chat/conversations/${CONVERSATION_ID}/messages`
      ) {
        if (opts.onPostMessage !== undefined) {
          return opts.onPostMessage(parseJsonRecord(bodyText));
        }
        return jsonResponse({ ok: true, mode: 'started' }, 202);
      }

      return jsonResponse(
        { error: `Unhandled route: ${method} ${pathname}` },
        404,
      );
    },
  );

  vi.stubGlobal('fetch', fetchMock);

  return {
    requests,
    setFrames(nextFrames: unknown[]) {
      frames = [...nextFrames];
    },
    setTurnInProgress(active: boolean) {
      turnInProgress = active;
    },
  };
}

async function submitComposer(text: string): Promise<void> {
  const user = userEvent.setup();
  const textbox = await screen.findByRole('textbox');
  await user.click(textbox);
  await user.type(textbox, text);
  await user.keyboard('{Enter}');
}

describe('上下文压缩（compaction）· 前端黑盒 E2E', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('自动压缩进度与落卡：直播流收到进度显示「正在压缩上下文…」，完成后展示「已自动压缩上下文」卡片并可展开完整摘要', async () => {
    const liveStream = createControlledSseStream();
    const initialFrames = [
      userMessageFrame(1, 'u-1', '请梳理认证模块重构范围'),
      assistantMessageFrame(2, 'a-1', '已整理 12 处调用点'),
    ];
    const autoSummary =
      '完整摘要：已排查认证模块 12 处调用点，保留 src/auth/middleware.ts 关键结论。';

    const router = installFetchRouter({
      initialFrames,
      turnInProgress: true,
      onStream: () => liveStream.response,
    });

    renderConversationPage();

    liveStream.push('turn-state', { turnActive: true });
    liveStream.push('chunk', {
      chunk: {
        type: 'data-compaction-status',
        id: 'comp-progress-1',
        transient: true,
        data: { status: 'running', trigger: 'auto' },
      },
    });

    expect(await screen.findByText('正在压缩上下文…')).toBeTruthy();

    const checkpoint = compactionCheckpointFrame(3, 'comp-auto-1', {
      trigger: 'auto',
      upToMessageId: 'a-1',
      summary: autoSummary,
      tokensBefore: 168_000,
      tokensAfter: 28_000,
      summarizedMessageCount: 12,
      durationMs: 4_200,
    });
    router.setFrames([...initialFrames, checkpoint]);
    router.setTurnInProgress(false);

    liveStream.push('message', checkpoint);
    liveStream.push('turn-state', { turnActive: false });
    liveStream.close();

    const cardHeading = await screen.findByText('已自动压缩上下文');
    expect(cardHeading).toBeTruthy();
    expect(await screen.findByText(/12\s*条消息/)).toBeTruthy();
    expect(await screen.findByText(/168k/i)).toBeTruthy();
    expect(await screen.findByText(/28k/i)).toBeTruthy();
    expect(await screen.findByText(/4\.2\s*s|4200\s*ms/i)).toBeTruthy();

    // 点击卡片展开完整摘要
    const user = userEvent.setup();
    await user.click(cardHeading);
    expect(await screen.findByText(autoSummary)).toBeTruthy();
  });

  it('裸 `/compact`（压完即停）：发送后调用 compact 接口且不发普通消息，显示「已手动压缩上下文」分隔卡片且无额外回复', async () => {
    const initialFrames = [
      userMessageFrame(1, 'u-1', '检查缓存过期策略'),
      assistantMessageFrame(2, 'a-1', '当前缺省 TTL 为 300 秒'),
    ];
    const manualSummary = '手动摘要：已确认缓存缺省 TTL 为 300 秒。';
    const checkpoint = compactionCheckpointFrame(3, 'comp-manual-1', {
      trigger: 'manual',
      upToMessageId: 'a-1',
      summary: manualSummary,
      tokensBefore: 42_000,
      tokensAfter: 8_000,
      summarizedMessageCount: 2,
      durationMs: 1_800,
    });

    const router = installFetchRouter({
      initialFrames,
      onCompact: () => {
        router.setFrames([...initialFrames, checkpoint]);
        return jsonResponse({
          ok: true,
          status: 'compacted',
          tokensBefore: 42_000,
          tokensAfter: 8_000,
          summarizedMessageCount: 2,
          durationMs: 1_800,
        });
      },
    });

    renderConversationPage();
    expect(await screen.findByText('当前缺省 TTL 为 300 秒')).toBeTruthy();

    await submitComposer('/compact');

    await waitFor(() => {
      expect(
        router.requests.some(
          (req) =>
            req.method === 'POST' &&
            req.url.includes(
              `/api/chat/conversations/${CONVERSATION_ID}/compact`,
            ),
        ),
      ).toBe(true);
    });

    expect(
      router.requests.some(
        (req) =>
          req.method === 'POST' &&
          req.url.includes(
            `/api/chat/conversations/${CONVERSATION_ID}/messages`,
          ),
      ),
    ).toBe(false);

    const card = await screen.findByText('已手动压缩上下文');
    expect(card).toBeTruthy();

    const user = userEvent.setup();
    await user.click(card);
    expect(await screen.findByText(manualSummary)).toBeTruthy();
  });

  it('空会话 `/compact`：返回 skipped（nothing_to_compact）时界面提示「暂无可压缩的对话」且不渲染分隔卡片', async () => {
    const router = installFetchRouter({
      initialFrames: [],
      onCompact: () =>
        jsonResponse({
          ok: true,
          status: 'skipped',
          reason: 'nothing_to_compact',
        }),
    });

    renderConversationPage();

    await submitComposer('/compact');

    expect(await screen.findByText('暂无可压缩的对话')).toBeTruthy();
    expect(screen.queryByText(/已手动压缩上下文|已自动压缩上下文/)).toBeNull();
    expect(
      router.requests.some(
        (req) =>
          req.method === 'POST' &&
          req.url.includes(
            `/api/chat/conversations/${CONVERSATION_ID}/messages`,
          ),
      ),
    ).toBe(false);
  });

  it('`/compact 保留关键结论，继续执行下一步`（压完即续）：携带 instructions 与 continueWith 调用接口并展示卡片与续跑回复', async () => {
    const initialFrames = [
      userMessageFrame(1, 'u-1', '排查数据库连接池泄漏'),
      assistantMessageFrame(2, 'a-1', '定位到 transaction 未在异常分支释放'),
    ];
    const followUpStream = createControlledSseStream();
    const instructionsText = '保留关键结论，继续执行下一步';
    const summaryText =
      '摘要：数据库连接池泄漏源于异常分支未释放 transaction。';
    const checkpoint = compactionCheckpointFrame(3, 'comp-manual-2', {
      trigger: 'manual',
      upToMessageId: 'a-1',
      summary: summaryText,
      tokensBefore: 64_000,
      tokensAfter: 12_000,
      summarizedMessageCount: 2,
      durationMs: 2_100,
      instructions: instructionsText,
    });
    const followUpReply = assistantMessageFrame(
      4,
      'a-2',
      '已补充 finally 释放逻辑并完成回归验证。',
    );

    let compactPayload: Record<string, unknown> = {};
    let streamCount = 0;

    const router = installFetchRouter({
      initialFrames,
      onStream: () => {
        streamCount += 1;
        if (streamCount === 1) {
          return staticSseResponse([
            ...initialFrames.map((frame) => ({
              event: 'message',
              data: frame,
            })),
            { event: 'queue', data: { queue: [] } },
            { event: 'turn-state', data: { turnActive: false } },
          ]);
        }
        return followUpStream.response;
      },
      onCompact: (body) => {
        compactPayload = body;
        router.setFrames([...initialFrames, checkpoint, followUpReply]);
        queueMicrotask(() => {
          followUpStream.push('turn-state', { turnActive: true });
          followUpStream.push('message', checkpoint);
          followUpStream.push('message', followUpReply);
          followUpStream.push('turn-state', { turnActive: false });
          followUpStream.close();
        });
        return jsonResponse({
          ok: true,
          status: 'compacted',
          tokensBefore: 64_000,
          tokensAfter: 12_000,
          summarizedMessageCount: 2,
          durationMs: 2_100,
          continued: true,
        });
      },
    });

    renderConversationPage();
    expect(
      await screen.findByText('定位到 transaction 未在异常分支释放'),
    ).toBeTruthy();

    await submitComposer(`/compact ${instructionsText}`);

    await waitFor(() => {
      expect(
        router.requests.some(
          (req) =>
            req.method === 'POST' &&
            req.url.includes(
              `/api/chat/conversations/${CONVERSATION_ID}/compact`,
            ),
        ),
      ).toBe(true);
    });

    expect(compactPayload['instructions']).toBe(instructionsText);
    expect(compactPayload['continueWith']).toBe(instructionsText);

    const card = await screen.findByText('已手动压缩上下文');
    expect(card).toBeTruthy();
    expect(
      await screen.findByText('已补充 finally 释放逻辑并完成回归验证。'),
    ).toBeTruthy();

    const user = userEvent.setup();
    await user.click(card);
    expect(await screen.findByText(summaryText)).toBeTruthy();
    expect(await screen.findByText(new RegExp(instructionsText))).toBeTruthy();
  });

  it('并发与状态守卫（409）：服务端返回 409 时界面提示稍后再试且不插入压缩卡片', async () => {
    const initialFrames = [
      userMessageFrame(1, 'u-1', '上一轮任务'),
      assistantMessageFrame(2, 'a-1', '正在等待审批或交权'),
    ];

    installFetchRouter({
      initialFrames,
      onCompact: () => jsonResponse({ error: 'Cannot compact right now' }, 409),
    });

    renderConversationPage();
    expect(await screen.findByText('正在等待审批或交权')).toBeTruthy();

    await submitComposer('/compact');

    expect(await screen.findByText(/稍后再试/)).toBeTruthy();
    expect(screen.queryByText(/已手动压缩上下文|已自动压缩上下文/)).toBeNull();
  });

  it('压缩进行中点击「停止本轮」按钮：调用 abort 接口', async () => {
    const liveStream = createControlledSseStream();
    const router = installFetchRouter({
      initialFrames: [userMessageFrame(1, 'u-1', '执行长任务')],
      turnInProgress: true,
      onStream: () => liveStream.response,
      onAbort: () => jsonResponse({ ok: true, queue: [] }),
    });

    renderConversationPage();
    liveStream.push('turn-state', { turnActive: true });
    liveStream.push('chunk', {
      chunk: {
        type: 'data-compaction-status',
        id: 'comp-progress-stop',
        transient: true,
        data: { status: 'running', trigger: 'auto' },
      },
    });

    expect(await screen.findByText('正在压缩上下文…')).toBeTruthy();

    const user = userEvent.setup();
    const stopButton = await screen.findByRole('button', { name: '停止本轮' });
    await user.click(stopButton);

    await waitFor(() => {
      expect(
        router.requests.some(
          (req) =>
            req.method === 'POST' &&
            req.url.includes(
              `/api/chat/conversations/${CONVERSATION_ID}/abort`,
            ),
        ),
      ).toBe(true);
    });
    liveStream.close();
  });

  it('刷新回放历史完整：重新挂载页面后压缩前消息（含工具调用与输出）逐条保留，分隔卡片可展开摘要', async () => {
    const summaryText = '回放摘要：已验证 build 脚本通过，准备发布。';
    const frames = [
      userMessageFrame(1, 'u-1', '请运行构建检查'),
      {
        seq: 2,
        message: {
          id: 'a-1',
          role: 'assistant',
          parts: [
            {
              type: 'tool-bash',
              toolCallId: 'call-build-1',
              state: 'output-available',
              input: { command: 'pnpm build' },
              output: { exitCode: 0, stdout: 'BUILD_OK_SENTINEL' },
            },
            {
              type: 'text',
              text: '构建检查已完成',
              state: 'done',
            },
          ],
          metadata: { status: 'completed', turn: 1 },
        },
      },
      compactionCheckpointFrame(3, 'comp-replay-1', {
        trigger: 'manual',
        upToMessageId: 'a-1',
        summary: summaryText,
        tokensBefore: 88_000,
        tokensAfter: 16_000,
        summarizedMessageCount: 2,
        durationMs: 3_000,
      }),
      userMessageFrame(4, 'u-2', '继续下一步'),
      assistantMessageFrame(5, 'a-2', '好的，开始生成变更日志'),
    ];

    installFetchRouter({ initialFrames: frames });

    const firstRender = renderConversationPage();
    expect(await screen.findByText('请运行构建检查')).toBeTruthy();
    firstRender.unmount();

    // 模拟浏览器刷新后重新挂载
    renderConversationPage();

    expect(await screen.findByText('请运行构建检查')).toBeTruthy();
    expect(await screen.findByText('构建检查已完成')).toBeTruthy();
    expect(await screen.findByText('继续下一步')).toBeTruthy();
    expect(await screen.findByText('好的，开始生成变更日志')).toBeTruthy();

    const card = await screen.findByText('已手动压缩上下文');
    expect(card).toBeTruthy();

    const user = userEvent.setup();
    await user.click(card);
    expect(await screen.findByText(summaryText)).toBeTruthy();
  });
});
