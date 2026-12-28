/**
 * 真 workerd 上的子代理契约测试：
 * - D1 迁移包含 `agent_subagent_links` 表与对应索引；
 * - `GET /api/chat/conversations/:id/subagents` 返回正常；
 * - 子会话鉴权走共享 D1 查 `rootConversationId`（messages / stream / subagents / approvals / ws）。
 */
import type { SubagentLink } from '@runko/agent';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

import { chatDb } from '../src/db/instance.js';
import { sharedSubagentLinkStore } from '../src/db/live-state.js';
import { api, createConversation, json, signUp } from './helpers.js';

describe('Cloudflare D1 子代理迁移与鉴权', () => {
  it('D1 迁移包含 agent_subagent_links 表、索引与迁移记录', async () => {
    const tableRow = await env.DB.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
    )
      .bind('agent_subagent_links')
      .first<{ name: string }>();
    expect(tableRow?.name).toBe('agent_subagent_links');

    const indexRows = await env.DB.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? ORDER BY name ASC`,
    )
      .bind('agent_subagent_links')
      .all<{ name: string }>();
    expect(indexRows.results.map((row) => row.name)).toEqual(
      expect.arrayContaining([
        'agent_subagent_links_parent_call_idx',
        'agent_subagent_links_parent_created_idx',
        'agent_subagent_links_root_status_idx',
      ]),
    );

    const migrationRow = await env.DB.prepare(
      `SELECT name FROM kysely_migration WHERE name = ?`,
    )
      .bind('cf_002_subagent_links')
      .first<{ name: string }>();
    expect(migrationRow?.name).toBe('cf_002_subagent_links');
  });

  it('GET /api/chat/conversations/:id/subagents 正常返回，子会话鉴权走共享 D1 查 rootConversationId', async () => {
    const owner = await signUp('cf-subagent-owner');
    const stranger = await signUp('cf-subagent-stranger');
    const rootId = await createConversation(owner, 'cf-subagent-root');
    const childId = `child-${crypto.randomUUID()}`;
    const grandchildId = `grandchild-${crypto.randomUUID()}`;

    // 未登录 / 越权 / 空列表。
    expect(
      (await api(`/api/chat/conversations/${rootId}/subagents`)).status,
    ).toBe(401);
    expect(
      (
        await api(`/api/chat/conversations/${rootId}/subagents`, {
          cookie: stranger,
        })
      ).status,
    ).toBe(404);
    const emptyRes = await api(`/api/chat/conversations/${rootId}/subagents`, {
      cookie: owner,
    });
    expect(emptyRes.status).toBe(200);
    expect(await json<{ subagents: SubagentLink[] }>(emptyRes)).toEqual({
      subagents: [],
    });

    const store = sharedSubagentLinkStore(chatDb(env.DB));
    const childLink: SubagentLink = {
      childConversationId: childId,
      parentConversationId: rootId,
      rootConversationId: rootId,
      parentCallId: 'call-cf-1',
      agentName: 'research',
      depth: 1,
      status: 'completed',
      usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      summary: 'D1 link summary',
      createdAt: 1_700_000_000_000,
      settledAt: 1_700_000_001_000,
    };
    const grandchildLink: SubagentLink = {
      childConversationId: grandchildId,
      parentConversationId: childId,
      rootConversationId: rootId,
      parentCallId: 'call-cf-2',
      agentName: 'reviewer',
      depth: 2,
      status: 'completed',
      createdAt: 1_700_000_000_500,
      settledAt: 1_700_000_001_500,
    };
    await store.create(childLink);
    await store.create(grandchildLink);

    const listRes = await api(`/api/chat/conversations/${rootId}/subagents`, {
      cookie: owner,
    });
    expect(listRes.status).toBe(200);
    expect(await json<{ subagents: SubagentLink[] }>(listRes)).toEqual({
      subagents: [childLink],
    });

    // 子会话不在 conversations 表中；鉴权必须走共享 D1 查 rootConversationId。
    expect(
      (await api(`/api/chat/conversations/${childId}/messages`)).status,
    ).toBe(401);
    const strangerCases: readonly (readonly [string, RequestInit])[] = [
      [`/api/chat/conversations/${childId}/messages`, {}],
      [`/api/chat/conversations/${grandchildId}/messages`, {}],
      [`/api/chat/conversations/${childId}/stream`, {}],
      [`/api/chat/conversations/${childId}/subagents`, {}],
      [
        `/api/chat/conversations/${childId}/approvals/ghost`,
        { method: 'POST', body: JSON.stringify({ behavior: 'allow' }) },
      ],
    ];
    for (const [path, init] of strangerCases) {
      expect(
        (await api(path, { ...init, cookie: stranger })).status,
        path,
      ).toBe(404);
    }

    const ownerChildMessages = await api(
      `/api/chat/conversations/${childId}/messages`,
      { cookie: owner },
    );
    expect(ownerChildMessages.status).toBe(200);
    expect(await json<{ frames: unknown[] }>(ownerChildMessages)).toEqual({
      frames: [],
    });

    const ownerGrandchildMessages = await api(
      `/api/chat/conversations/${grandchildId}/messages`,
      { cookie: owner },
    );
    expect(ownerGrandchildMessages.status).toBe(200);

    const ownerChildStream = await api(
      `/api/chat/conversations/${childId}/stream`,
      { cookie: owner },
    );
    expect(ownerChildStream.status).toBe(200);
    await ownerChildStream.body?.cancel();

    const ownerChildSubagents = await api(
      `/api/chat/conversations/${childId}/subagents`,
      { cookie: owner },
    );
    expect(ownerChildSubagents.status).toBe(200);
    expect(
      await json<{ subagents: SubagentLink[] }>(ownerChildSubagents),
    ).toEqual({ subagents: [grandchildLink] });

    // WebSocket 通道同样按 rootConversationId 鉴权。
    const strangerWs = await api(`/api/chat/conversations/${childId}/ws`, {
      cookie: stranger,
      headers: { upgrade: 'websocket' },
    });
    const strangerSocket = strangerWs.webSocket;
    expect(strangerSocket).toBeTruthy();
    if (strangerSocket !== null && strangerSocket !== undefined) {
      const closeCode = new Promise<number>((resolve) => {
        strangerSocket.addEventListener('close', (event) =>
          resolve(event.code),
        );
      });
      strangerSocket.accept();
      expect(await closeCode).toBe(4004);
    }

    const ownerWs = await api(`/api/chat/conversations/${childId}/ws`, {
      cookie: owner,
      headers: { upgrade: 'websocket' },
    });
    expect(ownerWs.status).toBe(101);
    const ownerSocket = ownerWs.webSocket;
    expect(ownerSocket).toBeTruthy();
    if (ownerSocket !== null && ownerSocket !== undefined) {
      const closeCode = new Promise<number>((resolve) => {
        ownerSocket.addEventListener('close', (event) => resolve(event.code));
      });
      ownerSocket.accept();
      expect(await closeCode).toBe(1000);
    }
  });
});
