import type { Flavor } from '@runko/persist-kysely';
import type { SessionReader } from '@runko-chat/shared/middleware/auth';
import { sql } from 'kysely';

import type { Db } from './db/instance.js';

export const DEV_USER_ID = 'dev-user';
export const DEV_USER_NAME = 'Local Dev';
export const DEV_USER_EMAIL = 'dev@runko.local';
export const DEV_SESSION_ID = 'dev-session';
export const DEV_SESSION_TOKEN = 'dev-session-token';
export const DEV_SESSION_EXPIRES_AT = '2099-01-01T00:00:00.000Z';

export interface DevUserRecord {
  id: string;
  name: string;
  email: string;
  emailVerified: true;
  image: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DevSessionPayload {
  session: {
    id: string;
    userId: string;
    token: string;
    expiresAt: string;
    createdAt: string;
    updatedAt: string;
    ipAddress: null;
    userAgent: null;
  };
  user: DevUserRecord;
}

const devUserCache = new WeakMap<Db, Promise<DevUserRecord>>();

function normalizeTimestamp(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  return String(value);
}

/** 仅在非生产环境且显式开启 `DEV_AUTO_LOGIN`（`1`/`true`）时放行免登录兜底。 */
export function isDevAutoLoginEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (env.NODE_ENV === 'production') {
    return false;
  }
  const value = env.DEV_AUTO_LOGIN?.trim().toLowerCase();
  return value === '1' || value === 'true';
}

async function queryDevUser(db: Db): Promise<DevUserRecord | undefined> {
  const row =
    (await db
      .selectFrom('user')
      .select(['id', 'name', 'email', 'image', 'createdAt', 'updatedAt'])
      .where('id', '=', DEV_USER_ID)
      .executeTakeFirst()) ??
    (await db
      .selectFrom('user')
      .select(['id', 'name', 'email', 'image', 'createdAt', 'updatedAt'])
      .where('email', '=', DEV_USER_EMAIL)
      .executeTakeFirst());

  if (row === undefined) {
    return undefined;
  }

  return {
    id: row.id,
    name: row.name,
    email: row.email,
    emailVerified: true,
    image: row.image,
    createdAt: normalizeTimestamp(row.createdAt),
    updatedAt: normalizeTimestamp(row.updatedAt),
  };
}

/**
 * 幂等确保本地开发用户在 `user` 表里存在，满足 `conversations` 等表的外键约束。
 * 结果按 `Db` 实例缓存；若失败则清掉缓存以便下次重试。
 */
export function ensureDevUser(db: Db, flavor: Flavor): Promise<DevUserRecord> {
  const cached = devUserCache.get(db);
  if (cached !== undefined) {
    return cached;
  }

  const pending = (async (): Promise<DevUserRecord> => {
    const existing = await queryDevUser(db);
    if (existing !== undefined) {
      return existing;
    }

    const now = new Date().toISOString();
    if (flavor === 'postgres') {
      await sql`
        INSERT INTO "user" ("id", "name", "email", "emailVerified", "image", "createdAt", "updatedAt")
        VALUES (${DEV_USER_ID}, ${DEV_USER_NAME}, ${DEV_USER_EMAIL}, ${true}, ${null}, ${now}, ${now})
        ON CONFLICT DO NOTHING
      `.execute(db);
    } else {
      await db
        .insertInto('user')
        .values({
          id: DEV_USER_ID,
          name: DEV_USER_NAME,
          email: DEV_USER_EMAIL,
          emailVerified: 1,
          image: null,
          createdAt: now,
          updatedAt: now,
        })
        .onConflict((oc) => oc.doNothing())
        .execute();
    }

    const created = await queryDevUser(db);
    if (created === undefined) {
      throw new Error(
        `Failed to seed dev auto-login user (${DEV_USER_EMAIL}).`,
      );
    }
    return created;
  })();

  const tracked = pending.catch((error: unknown) => {
    devUserCache.delete(db);
    throw error;
  });
  devUserCache.set(db, tracked);
  return tracked;
}

/** 构造与 better-auth `get-session` 同构的本地开发会话载荷。 */
export async function getDevSession(
  db: Db,
  flavor: Flavor,
): Promise<DevSessionPayload> {
  const user = await ensureDevUser(db, flavor);
  return {
    session: {
      id: DEV_SESSION_ID,
      userId: user.id,
      token: DEV_SESSION_TOKEN,
      expiresAt: DEV_SESSION_EXPIRES_AT,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
      ipAddress: null,
      userAgent: null,
    },
    user,
  };
}

/**
 * 包装 `SessionReader`：开启 `DEV_AUTO_LOGIN` 且请求没有真实 session 时兜底返回开发会话；
 * 若请求已带有效登录 cookie，仍优先使用真实用户。
 */
export function createDevSessionReader(
  auth: SessionReader,
  db: Db,
  flavor: Flavor,
  env?: Record<string, string | undefined>,
): SessionReader {
  return {
    api: {
      async getSession(opts) {
        if (!isDevAutoLoginEnabled(env ?? process.env)) {
          return auth.api.getSession(opts);
        }
        const session = await auth.api.getSession(opts);
        if (session !== null) {
          return session;
        }
        return getDevSession(db, flavor);
      },
    },
  };
}
