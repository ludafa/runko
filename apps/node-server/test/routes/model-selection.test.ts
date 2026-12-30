import { createLocalProvider } from '@runko-chat/shared/agent/local-sandbox';
import { createSandboxManager } from '@runko-chat/shared/agent/sandbox-manager';
import { ConversationSchema } from '@runko-chat/shared/schemas/chat';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { availableProviders } from '../../src/agent/cloud-sandboxes.js';
import type { Db } from '../../src/db/instance.js';
import { buildChatApp } from '../helpers/chat-app.js';
import { silentLogger } from '../helpers/silent-logger.js';
import { createTestDb, seedUser } from '../helpers/test-db.js';

const USER_ID = 'user-model-select';
const MODELS = 'qwen3:30b,qwen3.8:27b-mlx,gemma4:26b-a4b-it-q4_K_M';

function createStubModel() {
  return new MockLanguageModelV4({
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: 'text-start', id: 't1' });
          controller.enqueue({ type: 'text-delta', id: 't1', delta: 'ok' });
          controller.enqueue({ type: 'text-end', id: 't1' });
          controller.enqueue({
            type: 'finish',
            finishReason: { unified: 'stop', raw: undefined },
            usage: {
              inputTokens: {
                total: 1,
                noCache: 1,
                cacheRead: 0,
                cacheWrite: 0,
              },
              outputTokens: { total: 1, text: 1, reasoning: 0 },
            },
          });
          controller.close();
        },
      }),
    }),
  });
}

describe('多模型选择路由', () => {
  let db: Db;

  beforeEach(async () => {
    vi.stubEnv('RUNKO_PROVIDER', 'openai-compatible');
    vi.stubEnv('OPENAI_COMPATIBLE_BASE_URL', 'http://127.0.0.1:11434/v1');
    vi.stubEnv('OPENAI_COMPATIBLE_MODEL', 'qwen3:30b');
    vi.stubEnv('OPENAI_COMPATIBLE_MODELS', MODELS);
    db = await createTestDb();
    await seedUser(db, USER_ID);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('GET /api/chat/config 暴露 availableModels 与 defaultModel', async () => {
    const sandboxManager = createSandboxManager(
      { local: createLocalProvider({ db, logger: silentLogger }) },
      { logger: silentLogger },
    );
    const { app } = buildChatApp({
      db,
      sandboxManager,
      resolveModel: () => createStubModel(),
      userId: USER_ID,
      availableProviders,
    });

    const response = await app.request('/api/chat/config');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      providers: ['local'],
      defaultProvider: 'local',
      model: 'openai-compatible',
      availableModels: [
        'qwen3:30b',
        'qwen3.8:27b-mlx',
        'gemma4:26b-a4b-it-q4_K_M',
      ],
      defaultModel: 'qwen3:30b',
      clusterConsole: true,
    });
  });

  it('POST .../messages 透传合法 model 与 reasoningEffort 给 resolveModel 并拒绝非法值', async () => {
    const seenSelections: unknown[] = [];
    const sandboxManager = createSandboxManager(
      { local: createLocalProvider({ db, logger: silentLogger }) },
      { logger: silentLogger },
    );
    const { app, runtime } = buildChatApp({
      db,
      sandboxManager,
      resolveModel: (selection) => {
        seenSelections.push(selection);
        return createStubModel();
      },
      userId: USER_ID,
      availableProviders,
    });

    const createdRes = await app.request('/api/chat/conversations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '模型切换测试' }),
    });
    expect(createdRes.status).toBe(201);
    const created = ConversationSchema.parse(await createdRes.json());

    const rejectedRes = await app.request(
      `/api/chat/conversations/${created.id}/messages`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'hi', model: 'not-allowed-model' }),
      },
    );
    expect(rejectedRes.status).toBe(400);

    const invalidEffortRes = await app.request(
      `/api/chat/conversations/${created.id}/messages`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'hi', reasoningEffort: 'extreme' }),
      },
    );
    expect(invalidEffortRes.status).toBe(400);
    expect(seenSelections).toEqual([]);

    const acceptedRes = await app.request(
      `/api/chat/conversations/${created.id}/messages`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'hi',
          model: 'gemma4:26b-a4b-it-q4_K_M',
          reasoningEffort: 'high',
        }),
      },
    );
    expect(acceptedRes.status).toBe(202);

    await vi.waitFor(() => {
      expect(seenSelections).toContainEqual({
        model: 'gemma4:26b-a4b-it-q4_K_M',
        reasoningEffort: 'high',
      });
    });
    await runtime.shutdown({ graceMs: 1_000 });
  });
});
