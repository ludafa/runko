/**
 * 子代理相关路由测试：
 * - `GET /api/chat/conversations/:id/subagents` 的 401 / 404 / 空列表 / 完整字段返回；
 * - 子会话 `messages` / `stream` / `approvals/:callId` 按 `rootConversationId` 校验属主；
 * - 子会话审批 `allow-session` 只落子会话 `conversation_grants`，不反向写入父/根会话。
 */
import type { SubagentLink } from '@runko/agent';
import {
  grantConversationApproval,
  hasConversationGrant,
} from '@runko-chat/shared/agent/conversation-grants';
import { resolveModel } from '@runko-chat/shared/agent/model';
import type { Db } from '@runko-chat/shared/agent/store';
import { createConversation } from '@runko-chat/shared/agent/store';
import { SubagentsListSchema } from '@runko-chat/shared/schemas/chat';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createChatPersistence } from '../../src/agent/persistence.js';
import {
  buildChatApp,
  fakeAuthMiddleware,
  unauthorizedMiddleware,
} from '../helpers/chat-app.js';
import { createFakeSandboxManager } from '../helpers/fake-sandbox-manager.js';
import type {
  FakeSessions,
  FakeTurnSession,
} from '../helpers/fake-turn-session.js';
import { createFakeSessions } from '../helpers/fake-turn-session.js';
import { createTestDb, seedUser } from '../helpers/test-db.js';

const OWNER_ID = 'user-owner';
const OTHER_ID = 'user-other';
const ROOT_ID = 'conv-root';
const CHILD_ID = 'conv-child';
const GRANDCHILD_ID = 'conv-grandchild';

function requireSubagentsStore(db: Db) {
  const store = createChatPersistence(db).subagents;
  if (store === undefined) {
    throw new Error('Expected persistence.subagents to be defined');
  }
  return store;
}

function requestReview(session: FakeTurnSession, callId: string) {
  return session.onReview?.({
    toolName: 'bash',
    input: { command: 'rm -rf build' },
    ctx: { callId, toolName: 'bash', session: { id: 'child-s', turn: 1 } },
  });
}

describe('subagent routes', () => {
  let db: Db;
  let sessions: FakeSessions;

  beforeEach(async () => {
    db = await createTestDb();
    sessions = createFakeSessions();
    await seedUser(db, OWNER_ID);
    await seedUser(db, OTHER_ID);
    await createConversation(db, {
      id: ROOT_ID,
      userId: OWNER_ID,
      title: '根会话',
      repo: null,
      branchName: null,
      sandboxName: `runko-chat-${ROOT_ID}`,
      provider: 'local',
    });
  });

  function makeApp(opts: { userId?: string; unauthorized?: boolean } = {}) {
    const sandboxManager = createFakeSandboxManager();
    return {
      sandboxManager,
      ...buildChatApp({
        db,
        sandboxManager,
        resolveModel: (modelId) => resolveModel(undefined, modelId),
        sessionFactory: sessions.factory,
        authMiddleware:
          opts.unauthorized === true ?
            unauthorizedMiddleware
          : fakeAuthMiddleware(opts.userId ?? OWNER_ID),
      }),
    };
  }

  it('GET /api/chat/conversations/:id/subagents returns 401, 404, empty list, and full fields', async () => {
    const unauth = makeApp({ unauthorized: true });
    expect(
      (await unauth.app.request(`/api/chat/conversations/${ROOT_ID}/subagents`))
        .status,
    ).toBe(401);

    const other = makeApp({ userId: OTHER_ID });
    expect(
      (await other.app.request(`/api/chat/conversations/${ROOT_ID}/subagents`))
        .status,
    ).toBe(404);
    expect(
      (await other.app.request('/api/chat/conversations/missing/subagents'))
        .status,
    ).toBe(404);

    const owner = makeApp();
    const emptyRes = await owner.app.request(
      `/api/chat/conversations/${ROOT_ID}/subagents`,
    );
    expect(emptyRes.status).toBe(200);
    expect(SubagentsListSchema.parse(await emptyRes.json())).toEqual({
      subagents: [],
    });

    const fullLink: SubagentLink = {
      childConversationId: CHILD_ID,
      parentConversationId: ROOT_ID,
      rootConversationId: ROOT_ID,
      parentCallId: 'call-parent-1',
      agentName: 'research',
      depth: 1,
      status: 'awaiting-parent',
      usage: {
        inputTokens: 120,
        outputTokens: 45,
        totalTokens: 165,
        cachedInputTokens: 30,
      },
      summary: 'Located the root cause in routes/chat.ts',
      escalation: {
        childCallId: 'call-esc-1',
        question: 'Proceed with fallback strategy?',
        options: ['yes', 'no'],
        requestedAt: 1_700_000_000_500,
      },
      createdAt: 1_700_000_000_000,
      settledAt: 1_700_000_001_000,
    };
    await requireSubagentsStore(db).create(fullLink);

    const listRes = await owner.app.request(
      `/api/chat/conversations/${ROOT_ID}/subagents`,
    );
    expect(listRes.status).toBe(200);
    expect(SubagentsListSchema.parse(await listRes.json())).toEqual({
      subagents: [fullLink],
    });
  });

  it('authorizes child messages, stream, and approvals via rootConversationId', async () => {
    const subagents = requireSubagentsStore(db);
    await subagents.create({
      childConversationId: CHILD_ID,
      parentConversationId: ROOT_ID,
      rootConversationId: ROOT_ID,
      parentCallId: 'call-spawn-1',
      agentName: 'coder',
      depth: 1,
      status: 'running',
      createdAt: 1_700_000_000_000,
    });
    await subagents.create({
      childConversationId: GRANDCHILD_ID,
      parentConversationId: CHILD_ID,
      rootConversationId: ROOT_ID,
      parentCallId: 'call-spawn-2',
      agentName: 'reviewer',
      depth: 2,
      status: 'completed',
      createdAt: 1_700_000_000_100,
      settledAt: 1_700_000_000_200,
    });

    const owner = makeApp();
    const other = makeApp({ userId: OTHER_ID });

    // 启动子会话一轮并挂起真实审批项。
    const enqueued = await owner.runtime.enqueue(CHILD_ID, {
      text: 'fix build',
      userId: OWNER_ID,
    });
    expect(enqueued.mode).toBe('started');
    const childSession = await sessions.next();
    await childSession.started;
    const pendingReview = requestReview(childSession, 'child-approval-1');
    const decisions = createChatPersistence(db).decisions;
    await vi.waitFor(async () => {
      expect(await decisions.listPending(CHILD_ID)).toHaveLength(1);
    });

    // 非属主访问子会话与孙会话一律 404，且不得消耗审批。
    expect(
      (await other.app.request(`/api/chat/conversations/${CHILD_ID}/messages`))
        .status,
    ).toBe(404);
    expect(
      (
        await other.app.request(
          `/api/chat/conversations/${GRANDCHILD_ID}/messages`,
        )
      ).status,
    ).toBe(404);
    expect(
      (await other.app.request(`/api/chat/conversations/${CHILD_ID}/stream`))
        .status,
    ).toBe(404);
    expect(
      (
        await other.app.request(
          `/api/chat/conversations/${CHILD_ID}/approvals/child-approval-1`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ behavior: 'allow' }),
          },
        )
      ).status,
    ).toBe(404);
    expect(await decisions.listPending(CHILD_ID)).toHaveLength(1);

    // 属主访问 messages / stream / approvals 均为 200。
    const msgRes = await owner.app.request(
      `/api/chat/conversations/${CHILD_ID}/messages`,
    );
    expect(msgRes.status).toBe(200);
    const grandchildMsgRes = await owner.app.request(
      `/api/chat/conversations/${GRANDCHILD_ID}/messages`,
    );
    expect(grandchildMsgRes.status).toBe(200);

    const streamRes = await owner.app.request(
      `/api/chat/conversations/${CHILD_ID}/stream`,
    );
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get('content-type')).toContain(
      'text/event-stream',
    );
    await streamRes.body?.cancel();

    const approvalRes = await owner.app.request(
      `/api/chat/conversations/${CHILD_ID}/approvals/child-approval-1`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ behavior: 'allow' }),
      },
    );
    expect(approvalRes.status).toBe(200);
    await expect(pendingReview).resolves.toEqual({ behavior: 'allow' });
    // 续期目标应指向共享沙盒的根会话 ID，而不是子会话 ID。
    expect(owner.sandboxManager.ensureLifetimeCalls).toContain(ROOT_ID);
    expect(owner.sandboxManager.ensureLifetimeCalls).not.toContain(CHILD_ID);

    childSession.finish();
  });

  it('writes allow-session grant only to the child conversation and never back to parent/root', async () => {
    await requireSubagentsStore(db).create({
      childConversationId: CHILD_ID,
      parentConversationId: ROOT_ID,
      rootConversationId: ROOT_ID,
      parentCallId: 'call-spawn-grant',
      agentName: 'coder',
      depth: 1,
      status: 'running',
      createdAt: 1_700_000_000_000,
    });

    const owner = makeApp();
    const enqueued = await owner.runtime.enqueue(CHILD_ID, {
      text: 'clean build artifacts',
      userId: OWNER_ID,
    });
    expect(enqueued.mode).toBe('started');
    const childSession = await sessions.next();
    await childSession.started;
    const pendingReview = requestReview(childSession, 'child-approval-grant');
    const decisions = createChatPersistence(db).decisions;
    await vi.waitFor(async () => {
      expect(await decisions.listPending(CHILD_ID)).toHaveLength(1);
    });

    const res = await owner.app.request(
      `/api/chat/conversations/${CHILD_ID}/approvals/child-approval-grant`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ behavior: 'allow-session' }),
      },
    );
    expect(res.status).toBe(200);
    await expect(pendingReview).resolves.toEqual({ behavior: 'allow' });

    expect(
      await hasConversationGrant(
        db,
        CHILD_ID,
        OWNER_ID,
        'bash',
        { command: 'rm -rf build' },
        undefined,
        '/',
      ),
    ).toBe(true);
    expect(
      await hasConversationGrant(
        db,
        ROOT_ID,
        OWNER_ID,
        'bash',
        { command: 'rm -rf build' },
        undefined,
        '/',
      ),
    ).toBe(false);

    const rows = await db
      .selectFrom('conversation_grants')
      .select(['conversation_id', 'user_id'])
      .execute();
    expect(rows.length).toBeGreaterThan(0);
    expect(new Set(rows.map((row) => row.conversation_id))).toEqual(
      new Set([CHILD_ID]),
    );

    // 反向确认：父会话已有授权时子会话可只读回查命中，且不新增子会话行。
    await grantConversationApproval(db, ROOT_ID, OWNER_ID, 'bash', {
      command: 'echo from-root',
    });
    const beforeChildCount = (
      await db
        .selectFrom('conversation_grants')
        .select('conversation_id')
        .where('conversation_id', '=', CHILD_ID)
        .execute()
    ).length;
    expect(
      await hasConversationGrant(
        db,
        CHILD_ID,
        OWNER_ID,
        'bash',
        { command: 'echo from-root' },
        [ROOT_ID],
      ),
    ).toBe(true);
    const afterChildCount = (
      await db
        .selectFrom('conversation_grants')
        .select('conversation_id')
        .where('conversation_id', '=', CHILD_ID)
        .execute()
    ).length;
    expect(afterChildCount).toBe(beforeChildCount);

    childSession.finish();
  });
});
