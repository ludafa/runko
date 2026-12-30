import { createRequireAuth } from '@runko-chat/shared/middleware/auth';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createDevSessionReader,
  DEV_USER_EMAIL,
  DEV_USER_ID,
  ensureDevUser,
  isDevAutoLoginEnabled,
} from '../src/dev-auth.js';
import { createTestDb } from './helpers/test-db.js';

describe('dev-auth', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('isDevAutoLoginEnabled 按环境变量与 NODE_ENV 开关', () => {
    expect(isDevAutoLoginEnabled({})).toBe(false);
    expect(isDevAutoLoginEnabled({ DEV_AUTO_LOGIN: '' })).toBe(false);
    expect(isDevAutoLoginEnabled({ DEV_AUTO_LOGIN: '0' })).toBe(false);
    expect(isDevAutoLoginEnabled({ DEV_AUTO_LOGIN: 'false' })).toBe(false);
    expect(isDevAutoLoginEnabled({ DEV_AUTO_LOGIN: '1' })).toBe(true);
    expect(isDevAutoLoginEnabled({ DEV_AUTO_LOGIN: 'true' })).toBe(true);
    expect(
      isDevAutoLoginEnabled({ NODE_ENV: 'production', DEV_AUTO_LOGIN: '1' }),
    ).toBe(false);
    expect(
      isDevAutoLoginEnabled({ NODE_ENV: 'production', DEV_AUTO_LOGIN: 'true' }),
    ).toBe(false);
  });

  it('未开启 DEV_AUTO_LOGIN 时，无登录态请求仍返回 401', async () => {
    vi.stubEnv('DEV_AUTO_LOGIN', '');
    const db = await createTestDb();
    const reader = createDevSessionReader(
      { api: { getSession: async () => null } },
      db,
      'sqlite',
    );
    const app = new Hono<{ Variables: { userId: string } }>();
    app.use('/api/*', createRequireAuth(reader));
    app.get('/api/me', (c) => c.json({ userId: c.get('userId') }));

    const res = await app.request('/api/me');
    expect(res.status).toBe(401);
  });

  it('开启 DEV_AUTO_LOGIN 时放行无登录态请求并幂等种下满足外键的本地用户', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('DEV_AUTO_LOGIN', '1');
    const db = await createTestDb();
    const reader = createDevSessionReader(
      { api: { getSession: async () => null } },
      db,
      'sqlite',
    );
    const app = new Hono<{ Variables: { userId: string } }>();
    app.use('/api/*', createRequireAuth(reader));
    app.get('/api/me', (c) => c.json({ userId: c.get('userId') }));

    const first = await app.request('/api/me');
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ userId: DEV_USER_ID });

    const second = await app.request('/api/me');
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ userId: DEV_USER_ID });

    const seeded = await ensureDevUser(db, 'sqlite');
    expect(seeded.id).toBe(DEV_USER_ID);
    expect(seeded.email).toBe(DEV_USER_EMAIL);

    const rows = await db
      .selectFrom('user')
      .select('id')
      .where('email', '=', DEV_USER_EMAIL)
      .execute();
    expect(rows).toEqual([{ id: DEV_USER_ID }]);

    const now = Date.now();
    await db
      .insertInto('conversations')
      .values({
        id: 'conv-dev-fk',
        user_id: DEV_USER_ID,
        title: 'FK check',
        repo: null,
        branch_name: null,
        sandbox_name: 'local-conv-dev-fk',
        provider: 'local',
        sandbox_id: null,
        github_installation_id: null,
        github_repo_id: null,
        status: 'active',
        last_active_at: now,
        available_skills_json: '[]',
        created_at: now,
      })
      .execute();
  });

  it('开启 DEV_AUTO_LOGIN 时若请求已有真实登录态，仍优先使用真实用户', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('DEV_AUTO_LOGIN', '1');
    const db = await createTestDb();
    const reader = createDevSessionReader(
      { api: { getSession: async () => ({ user: { id: 'real-user' } }) } },
      db,
      'sqlite',
    );
    const app = new Hono<{ Variables: { userId: string } }>();
    app.use('/api/*', createRequireAuth(reader));
    app.get('/api/me', (c) => c.json({ userId: c.get('userId') }));

    const res = await app.request('/api/me');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ userId: 'real-user' });
  });
});
