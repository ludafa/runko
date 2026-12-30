/**
 * **零配置那条路**：一个 key 都不配，从建会话到跑命令、弹审批、批准后执行，整条走通。
 *
 * 这里装的全是真东西：真的运行时、真的 core、真的文件工具、真的
 * [本地沙盒](../../../../docs/terms.md)（内存文件 + 纯 TS 的 bash），模型是
 * [演示模型](../../../../docs/terms.md)。只有「云沙盒」和「真 AI」不在场——而这正是要验的：
 * 没有它们，这个应用照样能用。
 */
import { createLocalProvider } from '@runko-chat/shared/agent/local-sandbox';
import { resolveModel } from '@runko-chat/shared/agent/model';
import { createSandboxManager } from '@runko-chat/shared/agent/sandbox-manager';
import { ConversationSchema } from '@runko-chat/shared/schemas/chat';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { availableProviders } from '../../src/agent/cloud-sandboxes.js';
import { createChatPersistence } from '../../src/agent/persistence.js';
import type { Db } from '../../src/db/instance.js';
import { buildChatApp } from '../helpers/chat-app.js';
import { silentLogger } from '../helpers/silent-logger.js';
import { createTestDb, seedUser } from '../helpers/test-db.js';

const USER_ID = 'user-1';

describe('零配置（本地沙盒 + 演示模型）', () => {
  let db: Db;

  beforeEach(async () => {
    // 一个 key 都不配：没有模型、没有云沙盒、没有仓库。
    for (const name of [
      'DEEPSEEK_API_BASE_URL',
      'DEEPSEEK_API_TOKEN',
      'VERCEL_TOKEN',
      'E2B_API_KEY',
      'GITHUB_APP_ID',
      'GITHUB_APP_SLUG',
      'GITHUB_APP_PRIVATE_KEY',
      'GITHUB_CLIENT_ID',
      'GITHUB_CLIENT_SECRET',
      'SANDBOX_PROVIDER',
    ]) {
      vi.stubEnv(name, '');
    }
    // 复述得快一点，测试不必为演示效果等着。
    vi.stubEnv('CHAT_DEMO_DELAY_MS', '0');
    db = await createTestDb();
    await seedUser(db, USER_ID);
  });

  function build() {
    const sandboxManager = createSandboxManager(
      { local: createLocalProvider({ db, logger: silentLogger }) },
      { logger: silentLogger },
    );
    // 这一组问的就是「按环境变量算出来的」能力，所以用生产那份。
    return buildChatApp({
      db,
      sandboxManager,
      resolveModel: (modelId) => resolveModel(undefined, modelId),
      userId: USER_ID,
      availableProviders,
    });
  }

  async function createConversation(
    app: ReturnType<typeof build>['app'],
  ): Promise<{ id: string; provider: string; repo: string | null }> {
    const response = await app.request('/api/chat/conversations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '零配置试跑' }),
    });
    expect(response.status).toBe(201);
    return ConversationSchema.parse(await response.json());
  }

  async function post(
    app: ReturnType<typeof build>['app'],
    id: string,
    text: string,
  ): Promise<void> {
    const response = await app.request(
      `/api/chat/conversations/${id}/messages`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      },
    );
    expect(response.status).toBe(202);
  }

  async function ledgerText(id: string): Promise<string> {
    const entries = await createChatPersistence(db).ledger.read(id);
    return JSON.stringify(entries.map((entry) => entry.message));
  }

  it('什么都没配也能建会话：落到本地沙盒，没有仓库与分支', async () => {
    const { app } = build();
    const created = await createConversation(app);

    expect(created.provider).toBe('local');
    expect(created.repo).toBeNull();
  });

  it('`GET /api/chat/config` 如实报告：只有本地沙盒可选，模型是演示模型', async () => {
    const { app } = build();
    const response = await app.request('/api/chat/config');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      providers: ['local'],
      defaultProvider: 'local',
      model: 'demo',
      // Node 版有集群控制台（`/console`）；Cloudflare 版没有，前端据此藏起入口。
      clusterConsole: true,
    });
  });

  it('点名一档没配的云沙盒：400，不去碰 GitHub 和沙盒', async () => {
    const { app } = build();
    const response = await app.request('/api/chat/conversations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '没配 Vercel',
        provider: 'vercel',
        repo: { installationId: 1, repoId: 2 },
      }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'sandbox provider "vercel" is not available on this server',
    });
  });

  it('发 `run: <命令>` → 命令真的在本地沙盒里跑了，输出进账本', async () => {
    const { app } = build();
    const created = await createConversation(app);

    await post(app, created.id, 'run: cat /README.md');

    await vi.waitFor(
      async () => {
        expect(await ledgerText(created.id)).toContain('示例项目');
      },
      { timeout: 10_000 },
    );
  });

  it('发普通的话 → 演示模型复述一遍，不调工具', async () => {
    const { app } = build();
    const created = await createConversation(app);

    await post(app, created.id, '你好呀');

    await vi.waitFor(
      async () => {
        const text = await ledgerText(created.id);
        expect(text).toContain('你好呀');
        expect(text).toContain('演示模型');
      },
      { timeout: 10_000 },
    );
  });

  it('**危险命令弹审批**，批准之后才真的执行', async () => {
    const { app, runtime } = build();
    const created = await createConversation(app);

    await post(app, created.id, 'run: rm -rf /dist');

    // 等审批卡片出现在裁决表里。
    const pending = await vi.waitFor(
      async () => {
        const rows = await createChatPersistence(db).decisions.listPending(
          created.id,
        );
        expect(rows).toHaveLength(1);
        return rows;
      },
      { timeout: 10_000 },
    );
    const callId = pending[0]?.toolCallId ?? '';
    expect(pending[0]?.toolName).toBe('bash');

    // 还没批准：这一轮停在等人上，命令一个字都没跑。
    expect((await runtime.getActivity(created.id)).active).toBe(true);
    expect(await ledgerText(created.id)).not.toContain('output-available');

    const approve = await app.request(
      `/api/chat/conversations/${created.id}/approvals/${callId}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ behavior: 'allow' }),
      },
    );
    expect(approve.status).toBe(200);

    // 批准之后**命令真的执行了**：账本里那次调用带上了结果，这一轮也收了尾。
    // 只断言「裁决不再 pending」是不够的——写下答复就会让它出 pending，跟有没有执行无关。
    await vi.waitFor(
      async () => {
        const text = await ledgerText(created.id);
        expect(text).toContain('output-available');
        expect(text).toContain('rm -rf /dist');
        expect((await runtime.getActivity(created.id)).active).toBe(false);
      },
      { timeout: 10_000 },
    );
    expect(
      await createChatPersistence(db).decisions.listPending(created.id),
    ).toHaveLength(0);
  });
});
