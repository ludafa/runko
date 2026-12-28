import Database from 'better-sqlite3';
import { Kysely, SqliteDialect } from 'kysely';
import { Migrator } from 'kysely/migration';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  grantConversationApproval,
  hasConversationGrant,
} from '../src/agent/conversation-grants.js';
import { appMigrationProvider } from '../src/db/migrations.js';
import type { ChatDatabase, Db } from '../src/db/schema.js';

const USER_ID = 'user-owner';
const OTHER_USER_ID = 'user-other';
const ROOT_ID = 'conv-root';
const PARENT_ID = 'conv-parent';
const CHILD_ID = 'conv-child';

async function createGrantsDb(): Promise<Db> {
  const db = new Kysely<ChatDatabase>({
    dialect: new SqliteDialect({ database: new Database(':memory:') }),
  });
  const migrator = new Migrator({
    db,
    provider: appMigrationProvider('sqlite'),
  });
  const { error } = await migrator.migrateToLatest();
  if (error !== undefined) {
    throw error;
  }
  return db;
}

describe('hasConversationGrant — subagent read-only fallback', () => {
  let db: Db;

  beforeEach(async () => {
    db = await createGrantsDb();
  });

  it('matches child grant directly without requiring fallbacks', async () => {
    await grantConversationApproval(db, CHILD_ID, USER_ID, 'bash', {
      command: 'rm -rf dist',
    });

    expect(
      await hasConversationGrant(db, CHILD_ID, USER_ID, 'bash', {
        command: 'rm -rf dist',
      }),
    ).toBe(true);
    expect(
      await hasConversationGrant(db, PARENT_ID, USER_ID, 'bash', {
        command: 'rm -rf dist',
      }),
    ).toBe(false);
  });

  it('falls back read-only to parent and root conversation grants for the same user', async () => {
    await grantConversationApproval(db, PARENT_ID, USER_ID, 'bash', {
      command: 'cd /repo && rm -rf build',
    });
    await grantConversationApproval(db, ROOT_ID, USER_ID, 'custom-tool', {
      target: 'staging',
    });

    // 无 fallback 时子会话未命中。
    expect(
      await hasConversationGrant(db, CHILD_ID, USER_ID, 'bash', {
        command: 'cd /repo',
      }),
    ).toBe(false);

    // 传入 [parentId, rootId]：命中父会话分段授权与根会话整串授权。
    expect(
      await hasConversationGrant(
        db,
        CHILD_ID,
        USER_ID,
        'bash',
        { command: 'cd /repo' },
        [CHILD_ID, PARENT_ID, PARENT_ID, ROOT_ID],
      ),
    ).toBe(true);
    expect(
      await hasConversationGrant(
        db,
        CHILD_ID,
        USER_ID,
        'custom-tool',
        { target: 'staging' },
        [PARENT_ID, ROOT_ID],
      ),
    ).toBe(true);

    // 含未授权新段的 bash 命令仍未命中。
    expect(
      await hasConversationGrant(
        db,
        CHILD_ID,
        USER_ID,
        'bash',
        { command: 'cd /repo && rm -rf other' },
        [PARENT_ID, ROOT_ID],
      ),
    ).toBe(false);

    // 不同用户即使在父/根上有授权也不放行。
    expect(
      await hasConversationGrant(
        db,
        CHILD_ID,
        OTHER_USER_ID,
        'custom-tool',
        { target: 'staging' },
        [PARENT_ID, ROOT_ID],
      ),
    ).toBe(false);

    // 只读回查不得向子会话写入任何授权行。
    const childRows = await db
      .selectFrom('conversation_grants')
      .select('conversation_id')
      .where('conversation_id', '=', CHILD_ID)
      .execute();
    expect(childRows).toEqual([]);
  });

  it('normalizes omitted cwd only when defaultCwd is provided', async () => {
    // 传 defaultCwd: '/' 时，显式 cwd: '/' 与省略 cwd 双向命中，不同目录仍不命中。
    await grantConversationApproval(
      db,
      PARENT_ID,
      USER_ID,
      'bash',
      { command: 'rm -rf dist', cwd: '/' },
      '/',
    );
    expect(
      await hasConversationGrant(
        db,
        CHILD_ID,
        USER_ID,
        'bash',
        { command: 'rm -rf dist' },
        [PARENT_ID],
        '/',
      ),
    ).toBe(true);
    expect(
      await hasConversationGrant(
        db,
        CHILD_ID,
        USER_ID,
        'bash',
        { command: 'rm -rf dist', cwd: '/src' },
        [PARENT_ID],
        '/',
      ),
    ).toBe(false);

    await grantConversationApproval(
      db,
      PARENT_ID,
      USER_ID,
      'bash',
      { command: 'rm -rf tmp' },
      '/',
    );
    expect(
      await hasConversationGrant(
        db,
        CHILD_ID,
        USER_ID,
        'bash',
        { command: 'rm -rf tmp', cwd: '/' },
        [PARENT_ID],
        '/',
      ),
    ).toBe(true);
    expect(
      await hasConversationGrant(
        db,
        CHILD_ID,
        USER_ID,
        'bash',
        { command: 'rm -rf tmp', cwd: '/src' },
        [PARENT_ID],
        '/',
      ),
    ).toBe(false);

    // 不传 defaultCwd 时，cwd: '/' 与省略 cwd 互不命中。
    await grantConversationApproval(db, PARENT_ID, USER_ID, 'bash', {
      command: 'rm -rf logs',
      cwd: '/',
    });
    expect(
      await hasConversationGrant(
        db,
        CHILD_ID,
        USER_ID,
        'bash',
        { command: 'rm -rf logs' },
        [PARENT_ID],
      ),
    ).toBe(false);

    await grantConversationApproval(db, PARENT_ID, USER_ID, 'bash', {
      command: 'rm -rf cache',
    });
    expect(
      await hasConversationGrant(
        db,
        CHILD_ID,
        USER_ID,
        'bash',
        { command: 'rm -rf cache', cwd: '/' },
        [PARENT_ID],
      ),
    ).toBe(false);
  });
});
