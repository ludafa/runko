import { createLocalProvider } from '@runko-chat/shared/agent/local-sandbox';
import { createSandboxManager } from '@runko-chat/shared/agent/sandbox-manager';
import { createConversation as createConversationRow } from '@runko-chat/shared/agent/store';
import { createChatTurnAssembly } from '@runko-chat/shared/agent/turn-assembly';
import { ConversationSchema } from '@runko-chat/shared/schemas/chat';
import { MockLanguageModelV4 } from 'ai/test';
import { beforeEach, describe, expect, it } from 'vitest';

import { availableProviders } from '../../src/agent/cloud-sandboxes.js';
import { defaultGithubApp } from '../../src/agent/github.js';
import type { Db } from '../../src/db/instance.js';
import { buildChatApp } from '../helpers/chat-app.js';
import { silentLogger } from '../helpers/silent-logger.js';
import { createTestDb, seedUser } from '../helpers/test-db.js';

const USER_ID = 'user-deep-research';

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

describe('deep-research 平台集成', () => {
  let db: Db;

  beforeEach(async () => {
    db = await createTestDb();
    await seedUser(db, USER_ID);
  });

  it('新建会话与历史空缓存会话的 availableSkills 均包含 deep-research', async () => {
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

    const createdRes = await app.request('/api/chat/conversations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '深度研究新会话', provider: 'local' }),
    });
    expect(createdRes.status).toBe(201);
    const created = ConversationSchema.parse(await createdRes.json());
    expect(created.availableSkills.map((skill) => skill.name)).toContain(
      'deep-research',
    );

    await createConversationRow(db, {
      id: 'legacy-conv',
      userId: USER_ID,
      title: '旧会话',
      repo: null,
      branchName: null,
      sandboxName: 'local-legacy-conv',
      provider: 'local',
    });

    const legacyRes = await app.request('/api/chat/conversations/legacy-conv');
    expect(legacyRes.status).toBe(200);
    const legacy = ConversationSchema.parse(await legacyRes.json());
    expect(legacy.availableSkills.map((skill) => skill.name)).toContain(
      'deep-research',
    );
  });

  it('父会话注入 deep-research 与 web-search，子 research 会话保留 web-search 但不注入 deep-research', async () => {
    const sandboxManager = createSandboxManager(
      { local: createLocalProvider({ db, logger: silentLogger }) },
      { logger: silentLogger },
    );
    await createConversationRow(db, {
      id: 'conv-research-parent',
      userId: USER_ID,
      title: '研究父会话',
      repo: null,
      branchName: null,
      sandboxName: 'local-conv-research-parent',
      provider: 'local',
    });

    const assembly = createChatTurnAssembly({
      db,
      sandboxManager,
      resolveModel: () => createStubModel(),
      githubApp: defaultGithubApp,
      logger: silentLogger,
      env: {
        EXA_API_KEY: 'test-exa-key',
        RUNKO_DEFAULT_SUBAGENTS: '1',
      },
    });

    const controller = new AbortController();
    const parentPrep = await assembly.prepareTurn({
      conversationId: 'conv-research-parent',
      input: { text: '/deep-research 调研一下', userId: USER_ID },
      turnNumber: 1,
      signal: controller.signal,
    });
    expect(parentPrep.skills?.map((skill) => skill.name)).toContain(
      'deep-research',
    );
    expect(parentPrep.tools?.['web-search']).toBeDefined();
    expect(parentPrep.subagents?.map((agent) => agent.name)).toContain(
      'research',
    );
    expect(parentPrep.instructions).toContain('web-search');

    const childPrep = await assembly.prepareTurn({
      conversationId: 'conv-research-child',
      input: { text: '检索一手资料', userId: USER_ID },
      turnNumber: 1,
      signal: controller.signal,
      subagent: {
        parentConversationId: 'conv-research-parent',
        rootConversationId: 'conv-research-parent',
        agentName: 'research',
        depth: 1,
        workspaceMode: 'inherit',
        hitl: 'auto-deny',
        parentFs: parentPrep.workspace,
      },
    });
    expect(childPrep.tools?.['web-search']).toBeDefined();
    expect(childPrep.skills?.map((skill) => skill.name) ?? []).not.toContain(
      'deep-research',
    );
  });
});
