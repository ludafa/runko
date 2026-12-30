import type { RunkoUIMessage } from '@runko/core';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConversationPage } from '@/pages/conversation';

import type { ChatReplayFrame, Conversation, SubagentSummary } from '../schema';

const PARENT_ID = 'conv-parent';

interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly url: string;
  readonly bodyText: string;
}

interface ControlledSseStream {
  readonly response: Response;
  push(data: unknown): void;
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

  const close = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    try {
      controllerRef?.close();
    } catch {
      /* stream already closed */
    }
  };

  return {
    response: new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }),
    push(data: unknown): void {
      if (closed) {
        return;
      }
      controllerRef?.enqueue(
        encoder.encode(`data: ${JSON.stringify(data)}\n\n`),
      );
    },
    close,
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeConversation(
  id: string,
  overrides: Partial<Conversation> = {},
): Conversation {
  return {
    id,
    title: '子代理测试会话',
    repo: null,
    branchName: null,
    sandboxName: `local-${id}`,
    provider: 'local',
    status: 'active',
    lastActiveAt: '2026-12-27T00:00:00.000Z',
    queuedMessages: [],
    availableSkills: [],
    turnInProgress: false,
    pendingDecisions: 0,
    createdAt: '2026-12-27T00:00:00.000Z',
    ...overrides,
  };
}

function makeSummary(
  overrides: Partial<SubagentSummary> = {},
): SubagentSummary {
  return {
    childConversationId: 'child-1',
    parentConversationId: PARENT_ID,
    rootConversationId: PARENT_ID,
    parentCallId: 'call-spawn-1',
    agentName: 'coder',
    depth: 1,
    status: 'completed',
    summary: '完成修改',
    createdAt: 1_000,
    settledAt: 3_500,
    usage: { inputTokens: 800, outputTokens: 200, totalTokens: 1_000 },
    ...overrides,
  };
}

function renderConversationPage(conversationId = PARENT_ID) {
  const rootRoute = createRootRoute({
    component: () => <ConversationPage conversationId={conversationId} />,
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({
      initialEntries: [`/chat/${conversationId}`],
    }),
  });
  return render(<RouterProvider router={router} />);
}

class FakeServer {
  readonly requests: RecordedRequest[] = [];
  private readonly conversations = new Map<string, Conversation>();
  private readonly messagesById = new Map<string, ChatReplayFrame[]>();
  private readonly subagentsById = new Map<string, SubagentSummary[]>();
  private readonly openStreams: ControlledSseStream[] = [];
  private readonly streamAttempts = new Map<string, number>();
  private streamHandler?: (
    conversationId: string,
    after: number,
    stream: ControlledSseStream,
    attempt: number,
  ) => void;

  constructor() {
    this.conversations.set(PARENT_ID, makeConversation(PARENT_ID));
  }

  setStreamHandler(
    handler: (
      conversationId: string,
      after: number,
      stream: ControlledSseStream,
      attempt: number,
    ) => void,
  ): void {
    this.streamHandler = handler;
  }

  setConversation(conversation: Conversation): void {
    this.conversations.set(conversation.id, conversation);
  }

  setMessages(
    conversationId: string,
    messages: readonly RunkoUIMessage[],
  ): void {
    this.messagesById.set(
      conversationId,
      messages.map((message, index) => ({ seq: index + 1, message })),
    );
  }

  setSubagents(
    conversationId: string,
    subagents: readonly SubagentSummary[],
  ): void {
    this.subagentsById.set(conversationId, [...subagents]);
  }

  install(): void {
    vi.stubGlobal('fetch', this.handleFetch);
  }

  closeAllStreams(): void {
    for (const stream of this.openStreams) {
      stream.close();
    }
    this.openStreams.length = 0;
  }

  private readonly handleFetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const rawUrl =
      typeof input === 'string' ? input
      : input instanceof URL ? input.toString()
      : input.url;
    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    const parsedUrl = new URL(rawUrl, 'http://localhost');
    const path = parsedUrl.pathname;
    const bodyText =
      typeof init?.body === 'string' ? init.body
      : input instanceof Request ? await input.clone().text()
      : '';

    this.requests.push({ method, path, url: rawUrl, bodyText });

    if (method === 'GET' && path === '/api/chat/config') {
      return jsonResponse({
        providers: ['local'],
        defaultProvider: 'local',
        model: 'demo',
        clusterConsole: false,
      });
    }

    if (method === 'GET' && path === '/api/chat/conversations') {
      return jsonResponse([...this.conversations.values()]);
    }

    const convMatch = /^\/api\/chat\/conversations\/([^/]+)$/.exec(path);
    if (method === 'GET' && convMatch !== null) {
      const id = decodeURIComponent(convMatch[1] ?? '');
      const conv = this.conversations.get(id);
      return conv !== undefined ?
          jsonResponse(conv)
        : jsonResponse({ error: 'not found' }, 404);
    }

    const messagesMatch =
      /^\/api\/chat\/conversations\/([^/]+)\/messages$/.exec(path);
    if (method === 'GET' && messagesMatch !== null) {
      const id = decodeURIComponent(messagesMatch[1] ?? '');
      return jsonResponse({ frames: this.messagesById.get(id) ?? [] });
    }

    const subagentsMatch =
      /^\/api\/chat\/conversations\/([^/]+)\/subagents$/.exec(path);
    if (method === 'GET' && subagentsMatch !== null) {
      const id = decodeURIComponent(subagentsMatch[1] ?? '');
      return jsonResponse({ subagents: this.subagentsById.get(id) ?? [] });
    }

    const streamMatch = /^\/api\/chat\/conversations\/([^/]+)\/stream$/.exec(
      path,
    );
    if (method === 'GET' && streamMatch !== null) {
      const id = decodeURIComponent(streamMatch[1] ?? '');
      const after = Number(parsedUrl.searchParams.get('after') ?? '0');
      const attempt = (this.streamAttempts.get(id) ?? 0) + 1;
      this.streamAttempts.set(id, attempt);
      const stream = createControlledSseStream();
      this.openStreams.push(stream);
      if (this.streamHandler !== undefined) {
        this.streamHandler(id, after, stream, attempt);
      } else {
        stream.push({ turnActive: false });
      }
      init?.signal?.addEventListener('abort', () => {
        stream.close();
      });
      return stream.response;
    }

    const telemetryMatch =
      /^\/api\/chat\/conversations\/([^/]+)\/turns\/([^/]+)\/telemetry$/.exec(
        path,
      );
    if (method === 'GET' && telemetryMatch !== null) {
      return jsonResponse({ events: [] });
    }

    const presenceMatch =
      /^\/api\/chat\/conversations\/([^/]+)\/presence$/.exec(path);
    if (method === 'POST' && presenceMatch !== null) {
      return new Response(null, { status: 204 });
    }

    const approvalMatch =
      /^\/api\/chat\/conversations\/([^/]+)\/approvals\/([^/]+)$/.exec(path);
    if (method === 'POST' && approvalMatch !== null) {
      return jsonResponse({ ok: true });
    }

    const questionMatch =
      /^\/api\/chat\/conversations\/([^/]+)\/questions\/([^/]+)$/.exec(path);
    if (method === 'POST' && questionMatch !== null) {
      return jsonResponse({ ok: true });
    }

    return jsonResponse({ error: `unhandled ${method} ${path}` }, 404);
  };
}

let server: FakeServer;

beforeEach(() => {
  window.localStorage.clear();
  server = new FakeServer();
  server.install();
});

afterEach(() => {
  server.closeAllStreams();
  vi.unstubAllGlobals();
});

describe('subagent UI black-box interactions', () => {
  it('renders no subagent-* elements when conversation has no subagents', async () => {
    server.setMessages(PARENT_ID, [
      { id: 'u-1', role: 'user', parts: [{ type: 'text', text: '你好' }] },
      {
        id: 'a-1',
        role: 'assistant',
        parts: [
          { type: 'text', text: '你好，没有派出子代理。', state: 'done' },
        ],
        metadata: { turn: 1, status: 'completed', usage: { totalTokens: 42 } },
      },
    ]);
    server.setSubagents(PARENT_ID, []);

    renderConversationPage();

    expect(await screen.findByText('你好，没有派出子代理。')).toBeVisible();
    await waitFor(() => {
      expect(
        server.requests.some(
          (req) =>
            req.method === 'GET' &&
            req.path === `/api/chat/conversations/${PARENT_ID}/subagents`,
        ),
      ).toBe(true);
    });

    expect(
      document.querySelectorAll('[data-testid^="subagent-"]'),
    ).toHaveLength(0);
    expect(screen.queryByTestId('waiting-for-subagent')).toBeNull();
    expect(screen.queryByTestId('waiting-for-you')).toBeNull();
  });

  it('renders a single card collapsed without group wrapper, and wraps 2+ parallel cards in subagent-progress-group', async () => {
    server.setMessages(PARENT_ID, [
      { id: 'u-1', role: 'user', parts: [{ type: 'text', text: '单个任务' }] },
      {
        id: 'a-single',
        role: 'assistant',
        parts: [
          {
            type: 'data-subagent-ref',
            id: 'ref-single',
            data: {
              callId: 'call-single',
              childConversationId: 'child-single',
              agentName: 'researcher',
              status: 'aborted',
            },
          },
        ],
        metadata: { turn: 1, status: 'completed' },
      },
    ]);
    server.setSubagents(PARENT_ID, [
      makeSummary({
        childConversationId: 'child-single',
        parentCallId: 'call-single',
        agentName: 'researcher',
        status: 'aborted',
        summary: '已取消调研',
      }),
    ]);

    const first = renderConversationPage();

    const singleCard = await screen.findByTestId('subagent-card');
    expect(singleCard).toHaveAttribute('data-subagent-status', 'stopped');
    expect(
      within(singleCard).getByTestId('subagent-card-status'),
    ).toHaveTextContent('已停止');
    expect(
      within(singleCard).getByTestId('subagent-card-toggle'),
    ).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('subagent-progress-group')).toBeNull();
    expect(screen.queryByTestId('subagent-drawer')).toBeNull();

    first.unmount();
    server.closeAllStreams();

    server.setMessages(PARENT_ID, [
      { id: 'u-2', role: 'user', parts: [{ type: 'text', text: '并行任务' }] },
      {
        id: 'a-parallel',
        role: 'assistant',
        parts: [
          {
            type: 'data-subagent-ref',
            id: 'ref-p1',
            data: {
              callId: 'call-p1',
              childConversationId: 'child-p1',
              agentName: 'coder',
              status: 'completed',
            },
          },
          {
            type: 'data-subagent-ref',
            id: 'ref-p2',
            data: {
              callId: 'call-p2',
              childConversationId: 'child-p2',
              agentName: 'reviewer',
              status: 'completed',
            },
          },
        ],
        metadata: { turn: 1, status: 'completed' },
      },
    ]);
    server.setSubagents(PARENT_ID, [
      makeSummary({
        childConversationId: 'child-p1',
        parentCallId: 'call-p1',
        agentName: 'coder',
      }),
      makeSummary({
        childConversationId: 'child-p2',
        parentCallId: 'call-p2',
        agentName: 'reviewer',
      }),
    ]);

    renderConversationPage();

    const group = await screen.findByTestId('subagent-progress-group');
    expect(within(group).getAllByTestId('subagent-card')).toHaveLength(2);
    expect(screen.queryByTestId('subagent-drawer')).toBeNull();
  });

  it('mounts subagent-drawer lazily on toggle, fetches child messages and diff, and unmounts on close', async () => {
    const childId = 'child-drawer-1';
    server.setMessages(PARENT_ID, [
      { id: 'u-1', role: 'user', parts: [{ type: 'text', text: '检查改动' }] },
      {
        id: 'a-1',
        role: 'assistant',
        parts: [
          {
            type: 'data-subagent-ref',
            id: 'ref-drawer',
            data: {
              callId: 'call-drawer',
              childConversationId: childId,
              agentName: 'coder',
              status: 'completed',
              durationMs: 2_500,
            },
          },
        ],
        metadata: { turn: 1, status: 'completed' },
      },
    ]);
    server.setSubagents(PARENT_ID, [
      makeSummary({
        childConversationId: childId,
        parentCallId: 'call-drawer',
        agentName: 'coder',
      }),
    ]);
    server.setMessages(childId, [
      {
        id: 'cu-1',
        role: 'user',
        parts: [{ type: 'text', text: '修复空指针' }],
      },
      {
        id: 'ca-1',
        role: 'assistant',
        parts: [
          {
            type: 'data-file-change',
            id: 'cfc-1',
            data: { changes: [{ path: 'src/app.ts', kind: 'update' }] },
          },
          {
            type: 'tool-edit-file',
            toolCallId: 'child-edit-1',
            state: 'output-available',
            input: {
              path: 'src/app.ts',
              old_string: 'return user.name;',
              new_string: 'return user?.name ?? "";',
            },
            output: { ok: true },
          },
          {
            type: 'text',
            text: '已修复空指针并完成检查。',
            state: 'done',
          },
        ],
        metadata: { turn: 1, status: 'completed' },
      },
    ]);

    const user = userEvent.setup();
    renderConversationPage();

    const toggle = await screen.findByTestId('subagent-card-toggle');
    expect(screen.queryByTestId('subagent-drawer')).toBeNull();
    expect(
      server.requests.some(
        (req) => req.path === `/api/chat/conversations/${childId}/messages`,
      ),
    ).toBe(false);

    await user.click(toggle);

    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const drawer = await screen.findByTestId('subagent-drawer');
    expect(
      within(drawer).getByTestId('subagent-drawer-agent-id'),
    ).toHaveTextContent(childId);
    expect(
      await within(drawer).findByText('已修复空指针并完成检查。'),
    ).toBeVisible();
    const steps = within(drawer).getByTestId('subagent-drawer-steps');
    expect(steps).toHaveTextContent('已修复空指针并完成检查。');
    const diff = within(drawer).getByTestId('subagent-drawer-diff');
    expect(diff).toHaveTextContent('src/app.ts');
    expect(diff).toHaveTextContent('return user?.name ?? "";');

    expect(
      server.requests.some(
        (req) =>
          req.method === 'GET' &&
          req.path === `/api/chat/conversations/${childId}/messages`,
      ),
    ).toBe(true);

    await user.click(within(drawer).getByTestId('subagent-drawer-close'));

    await waitFor(() => {
      expect(screen.queryByTestId('subagent-drawer')).toBeNull();
    });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
  });

  it('posts bubbled approval decisions to the child conversation endpoint', async () => {
    const childId = 'child-approval-1';
    const childCallId = 'child-bash-1';

    server.setMessages(PARENT_ID, [
      { id: 'u-1', role: 'user', parts: [{ type: 'text', text: '运行清理' }] },
      {
        id: 'a-1',
        role: 'assistant',
        parts: [
          {
            type: 'data-subagent-ref',
            id: 'ref-approval',
            data: {
              callId: 'call-approval',
              childConversationId: childId,
              agentName: 'ops-agent',
              status: 'awaiting-human',
            },
          },
          {
            type: 'tool-spawn-agent',
            toolCallId: 'call-approval',
            state: 'input-available',
            input: { agent: 'ops-agent', prompt: '清理临时目录' },
          },
        ],
        metadata: {
          turn: 1,
          status: 'suspended',
          suspended: { callIds: ['call-approval'] },
        },
      },
    ]);
    server.setSubagents(PARENT_ID, [
      makeSummary({
        childConversationId: childId,
        parentCallId: 'call-approval',
        agentName: 'ops-agent',
        status: 'awaiting-human',
        summary: undefined,
        settledAt: undefined,
      }),
    ]);
    server.setMessages(childId, [
      { id: 'cu-1', role: 'user', parts: [{ type: 'text', text: '清理' }] },
      {
        id: 'ca-1',
        role: 'assistant',
        parts: [
          {
            type: 'tool-bash',
            toolCallId: childCallId,
            state: 'approval-requested',
            input: { command: 'rm -rf /tmp/demo' },
            approval: { id: childCallId },
          },
        ],
        metadata: {
          turn: 1,
          status: 'suspended',
          suspended: { callIds: [childCallId] },
        },
      },
    ]);

    const user = userEvent.setup();
    renderConversationPage();

    const approvalCard = await screen.findByTestId('subagent-approval-card');
    expect(approvalCard).toHaveAttribute('data-subagent-id', childId);
    const toggle = screen.getByTestId('subagent-card-toggle');
    expect(toggle.contains(approvalCard)).toBe(false);

    const allowButton = await within(approvalCard).findByRole('button', {
      name: '允许',
    });
    await user.click(allowButton);

    await waitFor(() => {
      const approvalPost = server.requests.find(
        (req) =>
          req.method === 'POST' &&
          req.path ===
            `/api/chat/conversations/${childId}/approvals/${childCallId}`,
      );
      expect(approvalPost).toBeDefined();
      expect(JSON.parse(approvalPost?.bodyText ?? '{}')).toEqual({
        behavior: 'allow',
      });
    });

    expect(
      server.requests.some(
        (req) =>
          req.method === 'POST' &&
          req.path.startsWith(
            `/api/chat/conversations/${PARENT_ID}/approvals/`,
          ),
      ),
    ).toBe(false);
  });

  it('keeps waiting-for-subagent and waiting-for-you strictly mutually exclusive', async () => {
    // Case A: only waiting on subagent execution (spawn-agent in input-available).
    server.setMessages(PARENT_ID, [
      {
        id: 'u-1',
        role: 'user',
        parts: [{ type: 'text', text: '派出子代理' }],
      },
      {
        id: 'a-1',
        role: 'assistant',
        parts: [
          {
            type: 'tool-spawn-agent',
            toolCallId: 'spawn-wait-1',
            state: 'input-available',
            input: { agent: 'coder', prompt: '执行' },
          },
        ],
        metadata: {
          turn: 1,
          status: 'suspended',
          suspended: { callIds: ['spawn-wait-1'] },
        },
      },
    ]);

    const first = renderConversationPage();
    expect(await screen.findByTestId('waiting-for-subagent')).toBeVisible();
    expect(screen.queryByTestId('waiting-for-you')).toBeNull();
    first.unmount();
    server.closeAllStreams();

    // Case B: spawn-agent itself is awaiting approval -> waiting-for-you only.
    server.setMessages(PARENT_ID, [
      {
        id: 'u-2',
        role: 'user',
        parts: [{ type: 'text', text: '审批子代理' }],
      },
      {
        id: 'a-2',
        role: 'assistant',
        parts: [
          {
            type: 'tool-spawn-agent',
            toolCallId: 'spawn-approval-1',
            state: 'approval-requested',
            input: { agent: 'coder', prompt: '执行' },
            approval: { id: 'spawn-approval-1' },
          },
        ],
        metadata: {
          turn: 1,
          status: 'suspended',
          suspended: { callIds: ['spawn-approval-1'] },
        },
      },
    ]);

    const second = renderConversationPage();
    expect(await screen.findByTestId('waiting-for-you')).toBeVisible();
    expect(screen.queryByTestId('waiting-for-subagent')).toBeNull();
    second.unmount();
    server.closeAllStreams();

    // Case C: both a subagent wait and a human approval exist -> mutually exclusive.
    server.setMessages(PARENT_ID, [
      { id: 'u-3', role: 'user', parts: [{ type: 'text', text: '混合等待' }] },
      {
        id: 'a-3',
        role: 'assistant',
        parts: [
          {
            type: 'tool-spawn-agent',
            toolCallId: 'spawn-wait-mix',
            state: 'input-available',
            input: { agent: 'coder', prompt: '执行' },
          },
          {
            type: 'tool-bash',
            toolCallId: 'bash-approval-mix',
            state: 'approval-requested',
            input: { command: 'ls' },
            approval: { id: 'bash-approval-mix' },
          },
        ],
        metadata: {
          turn: 1,
          status: 'suspended',
          suspended: { callIds: ['spawn-wait-mix', 'bash-approval-mix'] },
        },
      },
    ]);

    renderConversationPage();
    expect(await screen.findByTestId('waiting-for-subagent')).toBeVisible();
    expect(screen.queryByTestId('waiting-for-you')).toBeNull();
  });

  it('shows turn-stats-subagent-tokens after expanding turn-stats-button', async () => {
    server.setMessages(PARENT_ID, [
      { id: 'u-1', role: 'user', parts: [{ type: 'text', text: '统计用量' }] },
      {
        id: 'a-1',
        role: 'assistant',
        parts: [{ type: 'text', text: '任务完成。', state: 'done' }],
        metadata: {
          turn: 1,
          status: 'completed',
          durationMs: 12_000,
          usage: { inputTokens: 1_000, outputTokens: 200, totalTokens: 1_200 },
          subagentUsage: {
            inputTokens: 3_000,
            outputTokens: 500,
            totalTokens: 3_500,
          },
        },
      },
    ]);

    const user = userEvent.setup();
    renderConversationPage();

    const statsButton = await screen.findByTestId('turn-stats-button');
    expect(screen.queryByTestId('turn-stats-subagent-tokens')).toBeNull();

    await user.click(statsButton);

    const subagentTokens = await screen.findByTestId(
      'turn-stats-subagent-tokens',
    );
    expect(subagentTokens).toHaveTextContent(
      '3,500 tokens（输入 3,000 · 输出 500）',
    );
  });

  it('auto-reopens stream when suspended subagents settle and clears waiting UI without reload', async () => {
    const childA = 'child-auto-a';
    const childB = 'child-auto-b';
    const waitCallId = 'call-wait-auto';

    server.setConversation(
      makeConversation(PARENT_ID, { turnInProgress: false }),
    );
    server.setMessages(PARENT_ID, [
      { id: 'u-1', role: 'user', parts: [{ type: 'text', text: '并行调研' }] },
      {
        id: 'a-1',
        role: 'assistant',
        parts: [
          { type: 'step-start' },
          {
            type: 'tool-wait-agent',
            toolCallId: waitCallId,
            state: 'input-available',
            input: { agentIds: [childA, childB] },
          },
          {
            type: 'data-subagent-ref',
            id: childA,
            data: {
              callId: waitCallId,
              childConversationId: childA,
              agentName: 'research',
              status: 'running',
            },
          },
          {
            type: 'data-subagent-ref',
            id: childB,
            data: {
              callId: waitCallId,
              childConversationId: childB,
              agentName: 'research',
              status: 'running',
            },
          },
        ],
        metadata: {
          turn: 1,
          status: 'suspended',
          suspended: { callIds: [waitCallId], reason: 'awaiting-subagent' },
        },
      },
    ]);
    server.setSubagents(PARENT_ID, [
      makeSummary({
        childConversationId: childA,
        parentCallId: waitCallId,
        agentName: 'research',
        status: 'running',
        summary: undefined,
        settledAt: undefined,
      }),
      makeSummary({
        childConversationId: childB,
        parentCallId: waitCallId,
        agentName: 'research',
        status: 'running',
        summary: undefined,
        settledAt: undefined,
      }),
    ]);

    server.setStreamHandler((id, after, stream, attempt) => {
      if (id !== PARENT_ID) {
        stream.push({ turnActive: false });
        stream.close();
        return;
      }
      if (attempt === 1) {
        // 真实服务端行为：父轮已挂起，回 turnActive: false 后立即关流。
        stream.push({ turnActive: false });
        stream.close();
        return;
      }
      expect(after).toBe(2);
      stream.push({
        seq: 3,
        message: {
          id: 'a-1',
          role: 'assistant',
          parts: [
            { type: 'step-start' },
            {
              type: 'tool-wait-agent',
              toolCallId: waitCallId,
              state: 'output-available',
              input: { agentIds: [childA, childB] },
              output: { agents: [] },
            },
            {
              type: 'data-subagent-ref',
              id: childA,
              data: {
                callId: waitCallId,
                childConversationId: childA,
                agentName: 'research',
                status: 'completed',
              },
            },
            {
              type: 'data-subagent-ref',
              id: childB,
              data: {
                callId: waitCallId,
                childConversationId: childB,
                agentName: 'research',
                status: 'completed',
              },
            },
          ],
          metadata: {
            turn: 1,
            status: 'suspended',
            suspended: { callIds: [waitCallId], reason: 'awaiting-subagent' },
          },
        },
      });
      stream.push({
        seq: 4,
        message: {
          id: 'a-2',
          role: 'assistant',
          parts: [
            { type: 'step-start' },
            { type: 'text', text: '汇总报告已完成。', state: 'done' },
          ],
          metadata: {
            turn: 2,
            status: 'completed',
            usage: { totalTokens: 88 },
          },
        },
      });
      stream.push({ turnActive: false });
      stream.close();
    });

    renderConversationPage();

    expect(await screen.findByTestId('waiting-for-subagent')).toBeVisible();
    expect(screen.getByTestId('turn-suspended-subagent-bar')).toBeVisible();

    // 模拟 2 个子代理完成，下一次 /subagents 轮询即会触发 followSubagentResume()。
    server.setSubagents(PARENT_ID, [
      makeSummary({
        childConversationId: childA,
        parentCallId: waitCallId,
        agentName: 'research',
        status: 'completed',
        summary: 'A 完成',
        settledAt: 5_000,
      }),
      makeSummary({
        childConversationId: childB,
        parentCallId: waitCallId,
        agentName: 'research',
        status: 'completed',
        summary: 'B 完成',
        settledAt: 5_100,
      }),
    ]);

    expect(
      await screen.findByText('汇总报告已完成。', {}, { timeout: 4000 }),
    ).toBeVisible();
    await waitFor(() => {
      expect(screen.queryByTestId('waiting-for-subagent')).toBeNull();
      expect(screen.queryByTestId('turn-suspended-subagent-bar')).toBeNull();
    });
    expect(screen.getByTestId('turn-resumed-note')).toHaveTextContent(
      '在这里等待子代理挂起过，完成后已接着跑。',
    );
    const cards = screen.getAllByTestId('subagent-card');
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      expect(
        within(card).getByTestId('subagent-card-status'),
      ).toHaveTextContent('已完成');
    }
  });
});
