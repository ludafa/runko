/**
 * `POST /api/chat/conversations/:id/compact` 路由单测与转发清单测试。
 */
import type { AgentRuntime, CompactOutcome } from '@runko/agent';
import { createLocalProvider } from '@runko-chat/shared/agent/local-sandbox';
import { resolveModel } from '@runko-chat/shared/agent/model';
import { createSandboxManager } from '@runko-chat/shared/agent/sandbox-manager';
import { createConversation } from '@runko-chat/shared/agent/store';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createChatPersistence } from '../../src/agent/persistence.js';
import { createChatRuntime } from '../../src/agent/runtime.js';
import type { Db } from '../../src/db/instance.js';
import { createChatApp } from '../../src/routes/chat.js';
import { createForwarder } from '../../src/routes/forward.js';
import {
  fakeAuthMiddleware,
  unauthorizedMiddleware,
} from '../helpers/chat-app.js';
import { silentLogger } from '../helpers/silent-logger.js';
import { createTestDb, seedUser } from '../helpers/test-db.js';

const USER_ID = 'user-compact';
const OTHER_USER_ID = 'user-other';
const CONV_ID = 'conv-compact-1';
const HOLDER = 'http://replica-b:3900';

describe('POST /api/chat/conversations/:id/compact', () => {
  let db: Db;
  let baseRuntime: AgentRuntime;

  beforeEach(async () => {
    vi.restoreAllMocks();
    db = await createTestDb();
    await seedUser(db, USER_ID);
    await seedUser(db, OTHER_USER_ID);
    await createConversation(db, {
      id: CONV_ID,
      userId: USER_ID,
      title: '压缩路由测试',
      repo: null,
      branchName: null,
      sandboxName: `runko-chat-${CONV_ID}`,
      provider: 'local',
    });
    const sandboxManager = createSandboxManager(
      { local: createLocalProvider({ db, logger: silentLogger }) },
      { logger: silentLogger },
    );
    baseRuntime = createChatRuntime({
      db,
      sandboxManager,
      resolveModel: (modelId) => resolveModel(undefined, modelId),
      logger: silentLogger,
    });
  });

  function appWithCompact(
    outcome: CompactOutcome,
    opts: { userId?: string; unauthorized?: boolean } = {},
  ) {
    const compactSpy = vi.fn(() => Promise.resolve(outcome));
    const sandboxManager = createSandboxManager(
      { local: createLocalProvider({ db, logger: silentLogger }) },
      { logger: silentLogger },
    );
    const app = createChatApp({
      db,
      runtime: { ...baseRuntime, compact: compactSpy },
      decisions: createChatPersistence(db).decisions,
      sandboxManager,
      resolveModel: (modelId) => resolveModel(undefined, modelId),
      authMiddleware:
        opts.unauthorized === true ?
          unauthorizedMiddleware
        : fakeAuthMiddleware(opts.userId ?? USER_ID),
    });
    return { app, compactSpy };
  }

  it('鉴权与属主守卫：401 / 404', async () => {
    const unauth = appWithCompact(
      {
        status: 'skipped',
        reason: 'nothing_to_compact',
      },
      { unauthorized: true },
    );
    expect(
      (
        await unauth.app.request(`/api/chat/conversations/${CONV_ID}/compact`, {
          method: 'POST',
        })
      ).status,
    ).toBe(401);

    const other = appWithCompact(
      { status: 'skipped', reason: 'nothing_to_compact' },
      { userId: OTHER_USER_ID },
    );
    expect(
      (
        await other.app.request(`/api/chat/conversations/${CONV_ID}/compact`, {
          method: 'POST',
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await other.app.request('/api/chat/conversations/missing/compact', {
          method: 'POST',
        })
      ).status,
    ).toBe(404);
  });

  it('返回 200 skipped 与 compacted（bare 与 continueWith 映射为 boolean continued）', async () => {
    const skipped = appWithCompact({
      status: 'skipped',
      reason: 'nothing_to_compact',
    });
    const skippedRes = await skipped.app.request(
      `/api/chat/conversations/${CONV_ID}/compact`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      },
    );
    expect(skippedRes.status).toBe(200);
    expect(await skippedRes.json()).toEqual({
      ok: true,
      status: 'skipped',
      reason: 'nothing_to_compact',
    });

    const bare = appWithCompact({
      status: 'compacted',
      tokensBefore: 1000,
      tokensAfter: 200,
      summarizedMessageCount: 4,
      durationMs: 35,
    });
    const bareRes = await bare.app.request(
      `/api/chat/conversations/${CONV_ID}/compact`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instructions: '  keep paths  ' }),
      },
    );
    expect(bareRes.status).toBe(200);
    expect(await bareRes.json()).toEqual({
      ok: true,
      status: 'compacted',
      tokensBefore: 1000,
      tokensAfter: 200,
      summarizedMessageCount: 4,
      durationMs: 35,
    });
    expect(bare.compactSpy).toHaveBeenCalledWith(CONV_ID, {
      instructions: 'keep paths',
    });

    const cont = appWithCompact({
      status: 'compacted',
      tokensBefore: 1000,
      tokensAfter: 200,
      summarizedMessageCount: 4,
      durationMs: 35,
      continued: { mode: 'started' },
    });
    const contRes = await cont.app.request(
      `/api/chat/conversations/${CONV_ID}/compact`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          instructions: 'keep oauth',
          continueWith: 'add tests',
        }),
      },
    );
    expect(contRes.status).toBe(200);
    expect(await contRes.json()).toEqual({
      ok: true,
      status: 'compacted',
      tokensBefore: 1000,
      tokensAfter: 200,
      summarizedMessageCount: 4,
      durationMs: 35,
      continued: true,
    });
    expect(cont.compactSpy).toHaveBeenCalledWith(CONV_ID, {
      instructions: 'keep oauth',
      continueWith: { text: 'add tests', userId: USER_ID },
    });
  });

  it('映射 rejected 各原因到 409 / 503 与 failed 到 500', async () => {
    for (const reason of ['busy', 'awaiting_human', 'unfinished'] as const) {
      const { app } = appWithCompact({ status: 'rejected', reason });
      const res = await app.request(
        `/api/chat/conversations/${CONV_ID}/compact`,
        { method: 'POST' },
      );
      expect(res.status, reason).toBe(409);
    }

    for (const reason of ['shutting_down', 'held_by_other'] as const) {
      const { app } = appWithCompact({ status: 'rejected', reason });
      const res = await app.request(
        `/api/chat/conversations/${CONV_ID}/compact`,
        { method: 'POST' },
      );
      expect(res.status, reason).toBe(503);
      expect(res.headers.get('retry-after')).toBe('1');
    }

    const failed = appWithCompact({ status: 'failed', message: 'boom' });
    const failedRes = await failed.app.request(
      `/api/chat/conversations/${CONV_ID}/compact`,
      { method: 'POST' },
    );
    expect(failedRes.status).toBe(500);
    expect(await failedRes.json()).toEqual({ error: 'boom' });
  });

  it('多副本转发：compact 在 HOLDER_STATE_PATHS 中，会转给持有者', async () => {
    const forwarded: { url: string; method: string }[] = [];
    vi.stubGlobal(
      'fetch',
      (
        input: string | URL | Request,
        init?: RequestInit,
      ): Promise<Response> => {
        forwarded.push({ url: String(input), method: init?.method ?? 'GET' });
        return Promise.resolve(new Response('{}', { status: 200 }));
      },
    );
    const sandboxManager = createSandboxManager(
      { local: createLocalProvider({ db, logger: silentLogger }) },
      { logger: silentLogger },
    );
    const app = createChatApp({
      db,
      runtime: {
        ...baseRuntime,
        getActivity: () =>
          Promise.resolve({ active: true, local: false, holder: HOLDER }),
      },
      decisions: createChatPersistence(db).decisions,
      sandboxManager,
      resolveModel: (modelId) => resolveModel(undefined, modelId),
      authMiddleware: fakeAuthMiddleware(USER_ID),
      forwarder: createForwarder(
        { url: 'http://replica-a:3900' },
        silentLogger,
      ),
      forwardStream: false,
    });

    await app.request(`/api/chat/conversations/${CONV_ID}/compact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });

    expect(forwarded).toEqual([
      {
        url: `${HOLDER}/api/chat/conversations/${CONV_ID}/compact`,
        method: 'POST',
      },
    ]);
  });
});
