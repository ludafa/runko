/**
 * 上下文压缩（compaction）服务端黑盒端到端验收测试。
 *
 * 依据：
 * - docs/logic/engine/features/compaction.md（§2、§5、§7、§8）
 * - docs/terms.md（§七 上下文压缩）
 * - apps/node-server/openapi.yml
 *
 * 全程使用隔离临时 SQLite 数据库文件与真实 HTTP 路由（跑完即清理，不起常驻进程）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createLocalProvider } from '@runko-chat/shared/agent/local-sandbox';
import { createSandboxManager } from '@runko-chat/shared/agent/sandbox-manager';
import type { ChatDatabase } from '@runko-chat/shared/db/schema';
import type { LanguageModel } from 'ai';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import Database from 'better-sqlite3';
import { Kysely, SqliteDialect } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { createChatPersistence } from '../../src/agent/persistence.js';
import type { Db } from '../../src/db/instance.js';
import { migrateDatabase } from '../../src/db/migrate.js';
import { buildChatApp, unauthorizedMiddleware } from '../helpers/chat-app.js';
import { silentLogger } from '../helpers/silent-logger.js';
import { seedUser } from '../helpers/test-db.js';

const USER_ID = 'user-compaction-e2e';
const OTHER_USER_ID = 'user-other';

const MOCK_USAGE = {
  inputTokens: {
    total: 120,
    noCache: 120,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: {
    total: 32,
    text: 32,
    reasoning: undefined,
  },
};

// ---------------------------------------------------------------------------
// 公开契约 Zod schema（零 any、零 as、零 !）
// ---------------------------------------------------------------------------

const conversationCreatedSchema = z.object({
  id: z.string().min(1),
});

const conversationDetailSchema = z.object({
  id: z.string().min(1),
  turnInProgress: z.boolean(),
  pendingDecisions: z.number().int().min(0),
});

const activitySchema = z.object({
  active: z.boolean(),
  local: z.boolean(),
  holder: z.string().optional(),
});

const compactResponseSchema = z.object({
  ok: z.literal(true),
  status: z.enum(['compacted', 'skipped']),
  reason: z.string().optional(),
  tokensBefore: z.number().optional(),
  tokensAfter: z.number().optional(),
  summarizedMessageCount: z.number().optional(),
  durationMs: z.number().optional(),
  continued: z.boolean().optional(),
});

const messagePartSchema = z.looseObject({
  type: z.string(),
  text: z.string().optional(),
  toolCallId: z.string().optional(),
  state: z.string().optional(),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
});

const compactionMetadataSchema = z.looseObject({
  trigger: z.enum(['auto', 'manual', 'overflow']),
  upToMessageId: z.string().min(1),
});

const suspendedMetadataSchema = z.looseObject({
  callIds: z.array(z.string().min(1)),
  reason: z.string().optional(),
});

const ledgerMessageSchema = z.looseObject({
  id: z.string().min(1),
  role: z.string(),
  parts: z.array(messagePartSchema),
  metadata: z
    .looseObject({
      status: z.string().optional(),
      compaction: compactionMetadataSchema.optional(),
      suspended: suspendedMetadataSchema.optional(),
    })
    .optional(),
});

type LedgerMessage = z.infer<typeof ledgerMessageSchema>;

const messageFrameSchema = z.object({
  seq: z.number().int(),
  message: ledgerMessageSchema,
});

type MessageFrame = z.infer<typeof messageFrameSchema>;

const messagesListResponseSchema = z.object({
  frames: z.array(z.unknown()),
});

const rawChunkSchema = z.looseObject({
  type: z.string(),
  transient: z.boolean().optional(),
  data: z.unknown().optional(),
});

const rawChunkFrameSchema = z.object({
  seq: z.number().int().optional(),
  chunk: rawChunkSchema,
});

type RawChunkFrame = z.infer<typeof rawChunkFrameSchema>;

interface ParsedSseEvent {
  readonly event?: string;
  readonly data: unknown;
}

function parseSseEvents(body: string): ParsedSseEvent[] {
  const events: ParsedSseEvent[] = [];
  for (const block of body.split('\n\n')) {
    const trimmed = block.trim();
    if (trimmed.length === 0) {
      continue;
    }
    let eventName: string | undefined;
    const dataLines: string[] = [];
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('event: ')) {
        eventName = line.slice('event: '.length);
      } else if (line.startsWith('data: ')) {
        dataLines.push(line.slice('data: '.length));
      }
    }
    if (dataLines.length === 0) {
      continue;
    }
    const parsedData: unknown = JSON.parse(dataLines.join('\n'));
    events.push({
      ...(eventName !== undefined ? { event: eventName } : {}),
      data: parsedData,
    });
  }
  return events;
}

function extractMessageFrames(rawFrames: readonly unknown[]): MessageFrame[] {
  const result: MessageFrame[] = [];
  for (const frame of rawFrames) {
    const parsed = messageFrameSchema.safeParse(frame);
    if (parsed.success) {
      result.push(parsed.data);
    }
  }
  return result;
}

function extractChunkFrames(
  events: readonly ParsedSseEvent[],
): RawChunkFrame[] {
  const result: RawChunkFrame[] = [];
  for (const item of events) {
    const parsed = rawChunkFrameSchema.safeParse(item.data);
    if (parsed.success) {
      result.push(parsed.data);
    }
  }
  return result;
}

function messageText(message: LedgerMessage): string {
  return message.parts
    .filter((part) => part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text ?? '')
    .join('\n');
}

function isCompactionCheckpoint(message: LedgerMessage): boolean {
  return message.role === 'user' && message.metadata?.compaction !== undefined;
}

type MockStreamPart =
  | { readonly type: 'stream-start'; readonly warnings: [] }
  | { readonly type: 'text-start'; readonly id: string }
  | { readonly type: 'text-delta'; readonly id: string; readonly delta: string }
  | { readonly type: 'text-end'; readonly id: string }
  | {
      readonly type: 'tool-call';
      readonly toolCallId: string;
      readonly toolName: string;
      readonly input: string;
    }
  | {
      readonly type: 'finish';
      readonly finishReason: {
        readonly unified: 'stop' | 'tool-calls';
        readonly raw: undefined;
      };
      readonly usage: typeof MOCK_USAGE;
    };

function textChunks(text: string): MockStreamPart[] {
  return [
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: 't1' },
    { type: 'text-delta', id: 't1', delta: text },
    { type: 'text-end', id: 't1' },
    {
      type: 'finish',
      finishReason: { unified: 'stop', raw: undefined },
      usage: MOCK_USAGE,
    },
  ];
}

function textStream(text: string): ReadableStream<MockStreamPart> {
  return simulateReadableStream({
    chunks: textChunks(text),
    initialDelayInMs: null,
    chunkDelayInMs: null,
  });
}

function toolCallStream(
  toolCallId: string,
  toolName: string,
  input: Record<string, unknown>,
): ReadableStream<MockStreamPart> {
  return simulateReadableStream({
    chunks: [
      { type: 'stream-start', warnings: [] },
      {
        type: 'tool-call',
        toolCallId,
        toolName,
        input: JSON.stringify(input),
      },
      {
        type: 'finish',
        finishReason: { unified: 'tool-calls', raw: undefined },
        usage: MOCK_USAGE,
      },
    ],
    initialDelayInMs: null,
    chunkDelayInMs: null,
  });
}

interface RecordedModelCall {
  readonly promptJson: string;
  readonly abortSignal: AbortSignal | undefined;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function createDeferred<T>(): Deferred<T> {
  let resolver: ((value: T) => void) | undefined;
  const promise = new Promise<T>((resolve) => {
    resolver = resolve;
  });
  return {
    promise,
    resolve(value: T): void {
      resolver?.(value);
    },
  };
}

interface ScriptedModelController {
  readonly model: LanguageModel;
  readonly calls: RecordedModelCall[];
  enqueue(
    handler: (
      call: RecordedModelCall,
      callIndex: number,
    ) => Promise<ReadableStream> | ReadableStream,
  ): void;
  setDefault(
    handler: (
      call: RecordedModelCall,
      callIndex: number,
    ) => Promise<ReadableStream> | ReadableStream,
  ): void;
}

function createScriptedModel(): ScriptedModelController {
  const calls: RecordedModelCall[] = [];
  const queue: Array<
    (
      call: RecordedModelCall,
      callIndex: number,
    ) => Promise<ReadableStream> | ReadableStream
  > = [];
  let defaultHandler: (
    call: RecordedModelCall,
    callIndex: number,
  ) => Promise<ReadableStream> | ReadableStream = () => textStream('默认回复');

  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      const record: RecordedModelCall = {
        promptJson: JSON.stringify(options.prompt),
        abortSignal: options.abortSignal,
      };
      const callIndex = calls.length;
      calls.push(record);
      const next = queue.shift() ?? defaultHandler;
      const stream = await next(record, callIndex);
      return { stream };
    },
  });

  return {
    model,
    calls,
    enqueue(handler) {
      queue.push(handler);
    },
    setDefault(handler) {
      defaultHandler = handler;
    },
  };
}

function extractCompactBody(json: unknown) {
  return compactResponseSchema.parse(json);
}

async function openSqliteFileDb(filePath: string): Promise<Db> {
  const db = new Kysely<ChatDatabase>({
    dialect: new SqliteDialect({ database: new Database(filePath) }),
  });
  await migrateDatabase(db, 'sqlite', silentLogger);
  return db;
}

interface TestHarness {
  readonly db: Db;
  readonly dbPath: string;
  readonly modelController: ScriptedModelController;
  readonly app: ReturnType<typeof buildChatApp>['app'];
  readonly runtime: ReturnType<typeof buildChatApp>['runtime'];
}

function createAppOnDb(
  db: Db,
  modelController: ScriptedModelController,
  opts: {
    userId?: string;
    unauthorized?: boolean;
  } = {},
) {
  const sandboxManager = createSandboxManager(
    { local: createLocalProvider({ db, logger: silentLogger }) },
    { logger: silentLogger },
  );
  return buildChatApp({
    db,
    sandboxManager,
    resolveModel: () => modelController.model,
    userId: opts.userId ?? USER_ID,
    ...(opts.unauthorized === true ?
      { authMiddleware: unauthorizedMiddleware }
    : {}),
  });
}

async function createLocalConversation(
  app: TestHarness['app'],
  title = '压缩验收会话',
): Promise<string> {
  const res = await app.request('/api/chat/conversations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, provider: 'local' }),
  });
  expect(res.status).toBe(201);
  return conversationCreatedSchema.parse(await res.json()).id;
}

async function sendUserMessage(
  app: TestHarness['app'],
  conversationId: string,
  text: string,
): Promise<void> {
  const res = await app.request(
    `/api/chat/conversations/${conversationId}/messages`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    },
  );
  expect(res.status).toBe(202);
}

async function postCompact(
  app: TestHarness['app'],
  conversationId: string,
  body: { instructions?: string; continueWith?: string } = {},
): Promise<Response> {
  return app.request(`/api/chat/conversations/${conversationId}/compact`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function fetchMessageFrames(
  app: TestHarness['app'],
  conversationId: string,
): Promise<MessageFrame[]> {
  const res = await app.request(
    `/api/chat/conversations/${conversationId}/messages`,
  );
  expect(res.status).toBe(200);
  const parsed = messagesListResponseSchema.parse(await res.json());
  return extractMessageFrames(parsed.frames);
}

async function fetchActivity(app: TestHarness['app'], conversationId: string) {
  const res = await app.request(
    `/api/chat/conversations/${conversationId}/activity`,
  );
  expect(res.status).toBe(200);
  return activitySchema.parse(await res.json());
}

async function fetchDetail(app: TestHarness['app'], conversationId: string) {
  const res = await app.request(`/api/chat/conversations/${conversationId}`);
  expect(res.status).toBe(200);
  return conversationDetailSchema.parse(await res.json());
}

async function waitForTurnCount(
  app: TestHarness['app'],
  conversationId: string,
  minMessages: number,
): Promise<MessageFrame[]> {
  let latest: MessageFrame[] = [];
  await vi.waitFor(
    async () => {
      latest = await fetchMessageFrames(app, conversationId);
      const activity = await fetchActivity(app, conversationId);
      expect(latest.length).toBeGreaterThanOrEqual(minMessages);
      expect(activity.active).toBe(false);
    },
    { timeout: 10_000 },
  );
  return latest;
}

describe('上下文压缩（compaction）· 服务端黑盒 E2E', () => {
  let sqliteDir: string;
  let openDbs: Db[];
  let harness: TestHarness;

  beforeEach(async () => {
    vi.stubEnv('CHAT_APPROVAL_MODE', 'auto');
    vi.stubEnv('CHAT_DEMO_DELAY_MS', '0');
    sqliteDir = mkdtempSync(join(tmpdir(), 'runko-compaction-e2e-'));
    openDbs = [];
    const dbPath = join(sqliteDir, 'compaction.db');
    const db = await openSqliteFileDb(dbPath);
    openDbs.push(db);
    await seedUser(db, USER_ID);
    await seedUser(db, OTHER_USER_ID);
    const modelController = createScriptedModel();
    const { app, runtime } = createAppOnDb(db, modelController);
    harness = { db, dbPath, modelController, app, runtime };
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const db of openDbs) {
      await db.destroy();
    }
    rmSync(sqliteDir, { recursive: true, force: true });
  });

  it('鉴权与属主守卫：未登录返回 401，会话不存在或属于他人返回 404', async () => {
    const conversationId = await createLocalConversation(harness.app);

    const unauth = createAppOnDb(harness.db, harness.modelController, {
      unauthorized: true,
    });
    const unauthRes = await postCompact(unauth.app, conversationId);
    expect(unauthRes.status).toBe(401);

    const missingRes = await postCompact(harness.app, 'non-existent-conv');
    expect(missingRes.status).toBe(404);

    const otherUser = createAppOnDb(harness.db, harness.modelController, {
      userId: OTHER_USER_ID,
    });
    const foreignRes = await postCompact(otherUser.app, conversationId);
    expect(foreignRes.status).toBe(404);
  });

  it('空会话 `/compact`：零模型调用，返回 status: skipped 与 reason: nothing_to_compact，账本无新增记录', async () => {
    const conversationId = await createLocalConversation(
      harness.app,
      '空会话压缩',
    );
    const beforeFrames = await fetchMessageFrames(harness.app, conversationId);
    expect(beforeFrames).toHaveLength(0);

    const res = await postCompact(harness.app, conversationId);
    expect(res.status).toBe(200);
    const body = extractCompactBody(await res.json());
    expect(body.ok).toBe(true);
    expect(body.status).toBe('skipped');
    expect(body.reason).toBe('nothing_to_compact');
    expect(harness.modelController.calls).toHaveLength(0);

    const afterFrames = await fetchMessageFrames(harness.app, conversationId);
    expect(afterFrames).toHaveLength(0);
  });

  it('裸 `/compact`（压完即停）：零额外 agent 回复，检查点落盘且历史完整保留，后续对话正常续聊', async () => {
    const conversationId = await createLocalConversation(
      harness.app,
      '裸手动压缩',
    );

    harness.modelController.enqueue(() =>
      textStream('第一轮回答：已定位配置问题'),
    );
    await sendUserMessage(harness.app, conversationId, '帮我查一下配置问题');
    await waitForTurnCount(harness.app, conversationId, 2);

    harness.modelController.enqueue(() =>
      textStream('第二轮回答：确认缺省超时为 30s'),
    );
    await sendUserMessage(harness.app, conversationId, '确认一下缺省超时值');
    const beforeFrames = await waitForTurnCount(harness.app, conversationId, 4);
    const callsBefore = harness.modelController.calls.length;

    const summaryText =
      '摘要：已完成配置问题排查，缺省超时为 30s，下一步待补充测试。';
    harness.modelController.enqueue(() => textStream(summaryText));

    const compactRes = await postCompact(harness.app, conversationId);
    expect(compactRes.status).toBe(200);
    const compactBody = extractCompactBody(await compactRes.json());
    expect(compactBody.ok).toBe(true);
    expect(compactBody.status).toBe('compacted');
    expect(compactBody.continued).not.toBe(true);

    // 仅调用一次摘要模型，零额外 agent 回复轮
    expect(harness.modelController.calls.length).toBe(callsBefore + 1);

    const afterFrames = await fetchMessageFrames(harness.app, conversationId);
    expect(afterFrames.length).toBe(beforeFrames.length + 1);

    // 压缩前每一条历史消息原封不动保留
    for (let i = 0; i < beforeFrames.length; i += 1) {
      const prev = beforeFrames[i];
      const curr = afterFrames[i];
      expect(curr?.message.id).toBe(prev?.message.id);
      expect(curr?.message.role).toBe(prev?.message.role);
      if (prev !== undefined && curr !== undefined) {
        expect(messageText(curr.message)).toBe(messageText(prev.message));
      }
    }

    // 新增的最后一条为压缩检查点（role: 'user' 且含 metadata.compaction）
    const checkpoint = afterFrames.at(-1)?.message;
    expect(checkpoint).toBeDefined();
    expect(checkpoint?.role).toBe('user');
    expect(checkpoint?.metadata?.compaction?.trigger).toBe('manual');
    expect(checkpoint?.metadata?.compaction?.upToMessageId).toBeTruthy();
    if (checkpoint !== undefined) {
      expect(messageText(checkpoint)).toContain('缺省超时为 30s');
    }

    // 压完后再发新消息，会话正常继续，模型上下文包含摘要
    harness.modelController.enqueue(() =>
      textStream('续聊回答：收到，开始补测试'),
    );
    await sendUserMessage(harness.app, conversationId, '继续补单测吧');
    const finalFrames = await waitForTurnCount(
      harness.app,
      conversationId,
      afterFrames.length + 2,
    );
    expect(
      messageText(
        finalFrames.at(-1)?.message ?? {
          id: 'x',
          role: 'assistant',
          parts: [],
        },
      ),
    ).toContain('续聊回答');
    expect(harness.modelController.calls.at(-1)?.promptJson).toContain(
      '缺省超时为 30s',
    );
  });

  it('`/compact` 带 instructions 与 continueWith（压完即续）：摘要保留指令重点并自动开启下一轮完成回复', async () => {
    const conversationId = await createLocalConversation(
      harness.app,
      '压完即续',
    );

    harness.modelController.enqueue(() =>
      textStream('已排查 src/middleware/oauth.ts 中的 OAuth token 刷新逻辑。'),
    );
    await sendUserMessage(
      harness.app,
      conversationId,
      '排查 OAuth token 刷新为什么偶尔失效',
    );
    const beforeFrames = await waitForTurnCount(harness.app, conversationId, 2);

    const instructions = '保留 OAuth token 刷新的排查结论和文件路径';
    const continueWith = '现在给新中间件补单测';
    const summaryText =
      '任务目标：修复 OAuth token 刷新；关键路径：src/middleware/oauth.ts；结论：并发刷新缺锁。';

    harness.modelController.enqueue(() => textStream(summaryText));
    harness.modelController.enqueue(() =>
      textStream('已为 OAuth 刷新中间件补充并发单测并确认通过。'),
    );

    const compactRes = await postCompact(harness.app, conversationId, {
      instructions,
      continueWith,
    });
    expect(compactRes.status).toBe(200);
    const compactBody = extractCompactBody(await compactRes.json());
    expect(compactBody.ok).toBe(true);
    expect(compactBody.status).toBe('compacted');
    expect(compactBody.continued).toBe(true);

    // 摘要模型调用收到了引导指令
    const summaryCall = harness.modelController.calls[1];
    expect(summaryCall?.promptJson).toContain(instructions);

    // 等待续跑轮自动完成
    const afterFrames = await waitForTurnCount(
      harness.app,
      conversationId,
      beforeFrames.length + 3,
    );
    const checkpointFrame = afterFrames.find((frame) =>
      isCompactionCheckpoint(frame.message),
    );
    expect(checkpointFrame).toBeDefined();
    expect(checkpointFrame?.message.metadata?.compaction?.trigger).toBe(
      'manual',
    );
    if (checkpointFrame !== undefined) {
      expect(messageText(checkpointFrame.message)).toContain(
        'src/middleware/oauth.ts',
      );
    }

    const lastMessage = afterFrames.at(-1)?.message;
    expect(lastMessage?.role).toBe('assistant');
    if (lastMessage !== undefined) {
      expect(messageText(lastMessage)).toContain('补充并发单测');
    }

    // 续跑轮收到了摘要上下文与续跑指令
    const followUpCall = harness.modelController.calls.at(-1);
    expect(followUpCall?.promptJson).toContain('src/middleware/oauth.ts');
    expect(followUpCall?.promptJson).toContain(continueWith);
  });

  it('并发守卫（409）：轮运行中调用 `/compact` 返回 409，不写入检查点且不破坏当前轮', async () => {
    const conversationId = await createLocalConversation(
      harness.app,
      '运行中守卫',
    );

    harness.modelController.enqueue(() => textStream('第一轮完成'));
    await sendUserMessage(harness.app, conversationId, '先完成第一轮');
    const settledFrames = await waitForTurnCount(
      harness.app,
      conversationId,
      2,
    );

    const turnStarted = createDeferred<void>();
    const releaseTurn = createDeferred<void>();
    harness.modelController.enqueue(async () => {
      turnStarted.resolve();
      await releaseTurn.promise;
      return textStream('运行中那一轮正常收尾');
    });

    await sendUserMessage(harness.app, conversationId, '开始一个耗时轮');
    await turnStarted.promise;
    await vi.waitFor(async () => {
      expect((await fetchActivity(harness.app, conversationId)).active).toBe(
        true,
      );
    });

    const compactRes = await postCompact(harness.app, conversationId);
    expect(compactRes.status).toBe(409);

    releaseTurn.resolve();
    const afterFrames = await waitForTurnCount(
      harness.app,
      conversationId,
      settledFrames.length + 2,
    );
    expect(
      afterFrames.some((frame) => isCompactionCheckpoint(frame.message)),
    ).toBe(false);
    const lastMessage = afterFrames.at(-1)?.message;
    if (lastMessage !== undefined) {
      expect(messageText(lastMessage)).toContain('运行中那一轮正常收尾');
    }
  });

  it('状态守卫（409）：挂起等待 ask-user 答复态调用 `/compact` 返回 409，不破坏悬空调用', async () => {
    vi.stubEnv('CHAT_SUSPEND_MEMORY_WINDOW', '150');
    const suspendedDb = await openSqliteFileDb(
      join(sqliteDir, 'compaction-suspend.db'),
    );
    openDbs.push(suspendedDb);
    await seedUser(suspendedDb, USER_ID);
    const modelController = createScriptedModel();
    const { app } = createAppOnDb(suspendedDb, modelController);
    const conversationId = await createLocalConversation(app, '挂起态守卫');

    modelController.enqueue(() =>
      toolCallStream('call-ask-1', 'ask-user', {
        question: '确认是否继续发布？',
      }),
    );
    modelController.enqueue(() => textStream('已收到用户确认，继续完成'));

    await sendUserMessage(app, conversationId, 'ask: 确认是否继续发布？');

    let suspendedCallId = '';
    await vi.waitFor(
      async () => {
        const frames = await fetchMessageFrames(app, conversationId);
        const callId = frames.at(-1)?.message.metadata?.suspended?.callIds[0];
        const detail = await fetchDetail(app, conversationId);
        const activity = await fetchActivity(app, conversationId);
        expect(callId).toBeTruthy();
        expect(detail.pendingDecisions).toBe(1);
        expect(activity.active).toBe(false);
        suspendedCallId = callId ?? '';
      },
      { timeout: 10_000 },
    );

    const beforeFrames = await fetchMessageFrames(app, conversationId);
    const compactRes = await postCompact(app, conversationId);
    expect(compactRes.status).toBe(409);

    const afterRejectFrames = await fetchMessageFrames(app, conversationId);
    expect(afterRejectFrames).toHaveLength(beforeFrames.length);
    expect(
      afterRejectFrames.some((frame) => isCompactionCheckpoint(frame.message)),
    ).toBe(false);

    // 悬空调用完好无损：回答后恢复轮正常收尾
    const answerRes = await app.request(
      `/api/chat/conversations/${conversationId}/questions/${suspendedCallId}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ answer: '确认发布' }),
      },
    );
    expect(answerRes.status).toBe(200);

    await vi.waitFor(
      async () => {
        const frames = await fetchMessageFrames(app, conversationId);
        const last = frames.at(-1)?.message;
        expect(last?.metadata?.status).toBe('completed');
        expect((await fetchActivity(app, conversationId)).active).toBe(false);
      },
      { timeout: 10_000 },
    );
  });

  it('状态守卫（409）：挂起等待工具审批态调用 `/compact` 返回 409，不破坏审批悬空调用', async () => {
    vi.stubEnv('CHAT_APPROVAL_MODE', 'all');
    vi.stubEnv('CHAT_SUSPEND_MEMORY_WINDOW', '150');
    const approvalDb = await openSqliteFileDb(
      join(sqliteDir, 'compaction-approval.db'),
    );
    openDbs.push(approvalDb);
    await seedUser(approvalDb, USER_ID);
    const modelController = createScriptedModel();
    const { app } = createAppOnDb(approvalDb, modelController);
    const conversationId = await createLocalConversation(app, '审批挂起守卫');

    modelController.enqueue(() =>
      toolCallStream('call-bash-1', 'bash', { command: 'rm -rf /dist' }),
    );
    modelController.enqueue(() => textStream('命令执行完毕'));

    await sendUserMessage(app, conversationId, 'run: rm -rf /dist');

    await vi.waitFor(
      async () => {
        const frames = await fetchMessageFrames(app, conversationId);
        const callId = frames.at(-1)?.message.metadata?.suspended?.callIds[0];
        const detail = await fetchDetail(app, conversationId);
        const activity = await fetchActivity(app, conversationId);
        expect(callId).toBe('call-bash-1');
        expect(detail.pendingDecisions).toBe(1);
        expect(activity.active).toBe(false);
      },
      { timeout: 10_000 },
    );

    const beforeFrames = await fetchMessageFrames(app, conversationId);
    const compactRes = await postCompact(app, conversationId);
    expect(compactRes.status).toBe(409);

    const afterRejectFrames = await fetchMessageFrames(app, conversationId);
    expect(afterRejectFrames).toHaveLength(beforeFrames.length);
    expect(
      afterRejectFrames.some((frame) => isCompactionCheckpoint(frame.message)),
    ).toBe(false);
  });

  it('状态守卫（409）：交权待接手态调用 `/compact` 返回 409，账本零新增检查点', async () => {
    vi.stubEnv('RUNKO_NODE_URL', 'http://127.0.0.1:39991');
    const handoverDb = await openSqliteFileDb(
      join(sqliteDir, 'compaction-handover.db'),
    );
    openDbs.push(handoverDb);
    await seedUser(handoverDb, USER_ID);
    const modelController = createScriptedModel();
    const nodeA = createAppOnDb(handoverDb, modelController);
    const conversationId = await createLocalConversation(
      nodeA.app,
      '交权待接手守卫',
    );

    const started = createDeferred<void>();
    const neverFinish = createDeferred<void>();
    modelController.enqueue(async (call) => {
      started.resolve();
      await new Promise<void>((resolve) => {
        call.abortSignal?.addEventListener('abort', () => resolve(), {
          once: true,
        });
        void neverFinish.promise.then(resolve);
      });
      return textStream('被打断');
    });

    await sendUserMessage(nodeA.app, conversationId, '执行长任务触发交权');
    await started.promise;

    // 单节点下线且无存活接手节点：runtime.shutdown 进入交权收尾（标记待接手）
    await nodeA.runtime.shutdown({ graceMs: 100 });
    neverFinish.resolve();

    // 另一实例连接同一数据库发起 `/compact`，交权待接手态应被拒绝（409）
    vi.stubEnv('RUNKO_NODE_URL', 'http://127.0.0.1:39992');
    const nodeB = createAppOnDb(handoverDb, createScriptedModel());
    const beforeFrames = await fetchMessageFrames(nodeB.app, conversationId);
    const compactRes = await postCompact(nodeB.app, conversationId);
    expect(compactRes.status).toBe(409);

    const afterFrames = await fetchMessageFrames(nodeB.app, conversationId);
    expect(afterFrames).toHaveLength(beforeFrames.length);
    expect(
      afterFrames.some((frame) => isCompactionCheckpoint(frame.message)),
    ).toBe(false);
  });

  it('压缩中调用 `abort` 中止：摘要调用立即中止，不写入压缩检查点，历史与压缩前完全一致', async () => {
    const conversationId = await createLocalConversation(
      harness.app,
      '压缩中止零污染',
    );

    harness.modelController.enqueue(() => textStream('第一轮内容已记录'));
    await sendUserMessage(harness.app, conversationId, '记录一条重要上下文');
    const beforeFrames = await waitForTurnCount(harness.app, conversationId, 2);

    const summaryStarted = createDeferred<void>();
    let observedAbortSignal: AbortSignal | undefined;

    harness.modelController.enqueue(async (call) => {
      observedAbortSignal = call.abortSignal;
      summaryStarted.resolve();
      await new Promise<void>((resolve) => {
        if (call.abortSignal?.aborted === true) {
          resolve();
          return;
        }
        call.abortSignal?.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
      return textStream('不应落盘的半截摘要');
    });

    const compactPromise = postCompact(harness.app, conversationId);
    const raceOutcome = await Promise.race([
      summaryStarted.promise.then(() => 'started'),
      compactPromise.then((res) => `compact-ended-early:${String(res.status)}`),
    ]);
    expect(raceOutcome).toBe('started');

    const abortRes = await harness.app.request(
      `/api/chat/conversations/${conversationId}/abort`,
      { method: 'POST' },
    );
    expect(abortRes.status).toBe(200);
    expect(observedAbortSignal?.aborted).toBe(true);

    const compactRes = await compactPromise;
    if (compactRes.status === 200) {
      const compactBody = extractCompactBody(await compactRes.json());
      expect(compactBody.status).not.toBe('compacted');
    }

    const afterFrames = await fetchMessageFrames(harness.app, conversationId);
    expect(afterFrames).toHaveLength(beforeFrames.length);
    expect(
      afterFrames.some((frame) => isCompactionCheckpoint(frame.message)),
    ).toBe(false);
    for (let i = 0; i < beforeFrames.length; i += 1) {
      const prev = beforeFrames[i];
      const curr = afterFrames[i];
      expect(curr?.message.id).toBe(prev?.message.id);
      if (prev !== undefined && curr !== undefined) {
        expect(messageText(curr.message)).toBe(messageText(prev.message));
      }
    }
  });

  it('刷新与断线重连回放（`GET .../messages` & `GET .../stream?after=0`）：压缩前历史逐条完整保留', async () => {
    const conversationId = await createLocalConversation(
      harness.app,
      '压缩后回放验收',
    );

    harness.modelController.enqueue(() =>
      toolCallStream('call-replay-1', 'bash', {
        command: 'echo replay-history-sentinel',
      }),
    );
    harness.modelController.enqueue(() => textStream('工具输出已核对完毕'));
    await sendUserMessage(
      harness.app,
      conversationId,
      'run: echo replay-history-sentinel',
    );
    const beforeFrames = await waitForTurnCount(harness.app, conversationId, 2);

    const summaryText = '摘要：已执行 replay-history-sentinel 并核对输出。';
    harness.modelController.enqueue(() => textStream(summaryText));

    const compactRes = await postCompact(harness.app, conversationId);
    expect(compactRes.status).toBe(200);
    expect(extractCompactBody(await compactRes.json()).status).toBe(
      'compacted',
    );

    // 重新打开临时 SQLite 文件并创建全新应用实例，模拟重启 / 刷新页面
    const freshDb = await openSqliteFileDb(harness.dbPath);
    openDbs.push(freshDb);
    const fresh = createAppOnDb(freshDb, createScriptedModel());

    const replayedMessages = await fetchMessageFrames(
      fresh.app,
      conversationId,
    );
    expect(replayedMessages.length).toBe(beforeFrames.length + 1);

    // 校验压缩前全部消息（含工具调用与输出）逐条完整保留
    for (let i = 0; i < beforeFrames.length; i += 1) {
      const prev = beforeFrames[i];
      const curr = replayedMessages[i];
      expect(curr?.message.id).toBe(prev?.message.id);
      expect(curr?.message.role).toBe(prev?.message.role);
      expect(curr?.message.parts).toEqual(prev?.message.parts);
    }

    const checkpointFrame = replayedMessages.at(-1);
    expect(checkpointFrame).toBeDefined();
    expect(checkpointFrame?.message.role).toBe('user');
    expect(checkpointFrame?.message.metadata?.compaction?.trigger).toBe(
      'manual',
    );

    // 校验 GET .../stream?after=0 完整回放所有历史与检查点
    const streamRes = await fresh.app.request(
      `/api/chat/conversations/${conversationId}/stream?after=0`,
    );
    expect(streamRes.status).toBe(200);
    const sseEvents = parseSseEvents(await streamRes.text());
    const streamedMessages = extractMessageFrames(
      sseEvents.map((event) => event.data),
    );
    expect(streamedMessages.map((frame) => frame.seq)).toEqual(
      replayedMessages.map((frame) => frame.seq),
    );
    expect(
      streamedMessages.some((frame) =>
        JSON.stringify(frame.message.parts).includes('replay-history-sentinel'),
      ),
    ).toBe(true);
    expect(
      streamedMessages.some((frame) => isCompactionCheckpoint(frame.message)),
    ).toBe(true);

    // 校验 after=<checkpoint.seq> 可跳过已看过的历史
    const lastSeq = checkpointFrame?.seq ?? 0;
    const tailRes = await fresh.app.request(
      `/api/chat/conversations/${conversationId}/stream?after=${String(lastSeq)}`,
    );
    expect(tailRes.status).toBe(200);
    const tailMessages = extractMessageFrames(
      parseSseEvents(await tailRes.text()).map((event) => event.data),
    );
    expect(tailMessages).toHaveLength(0);
  });

  it('自动压缩：上下文水位逼近上限时直播流收到 `data-compaction-status` 进度帧并落盘 auto 检查点，历史零丢失', async () => {
    const conversationId = await createLocalConversation(
      harness.app,
      '自动压缩验收',
    );

    // 通过多轮大体积对话抬升上下文水位，越过常见 200k 窗口的 80% 触发阈值
    const largeChunk = 'context-padding-segment-0123456789abcdef '.repeat(
      4_800,
    );
    harness.modelController.setDefault(() =>
      textStream('已记录大段上下文并生成精简摘要。'),
    );

    // 逐轮发送大体积对话抬升上下文水位，并在每一轮都订阅直播流以捕获触发当轮的 transient `data-compaction-status` 帧
    const allChunkFrames: RawChunkFrame[] = [];
    let lastSeq = 0;
    let preCompactionSnapshot: MessageFrame[] | undefined;

    for (let turn = 1; turn <= 5; turn += 1) {
      const beforeTurnFrames = await fetchMessageFrames(
        harness.app,
        conversationId,
      );
      await sendUserMessage(
        harness.app,
        conversationId,
        `第 ${String(turn)} 轮上下文：\n${largeChunk}`,
      );
      const streamRes = await harness.app.request(
        `/api/chat/conversations/${conversationId}/stream?after=${String(lastSeq)}`,
      );
      expect(streamRes.status).toBe(200);
      const sseEvents = parseSseEvents(await streamRes.text());
      allChunkFrames.push(...extractChunkFrames(sseEvents));

      const afterTurnFrames = await waitForTurnCount(
        harness.app,
        conversationId,
        beforeTurnFrames.length + 2,
      );
      lastSeq = afterTurnFrames.at(-1)?.seq ?? lastSeq;

      if (
        preCompactionSnapshot === undefined &&
        afterTurnFrames.some(
          (frame) => frame.message.metadata?.compaction?.trigger === 'auto',
        )
      ) {
        preCompactionSnapshot = beforeTurnFrames;
      }
    }

    const compactionProgressFrames = allChunkFrames.filter(
      (frame) => frame.chunk.type === 'data-compaction-status',
    );
    expect(compactionProgressFrames.length).toBeGreaterThanOrEqual(1);
    expect(
      compactionProgressFrames.every((frame) => frame.seq === undefined),
    ).toBe(true);

    const finalFrames = await fetchMessageFrames(harness.app, conversationId);
    const autoCheckpoints = finalFrames.filter(
      (frame) => frame.message.metadata?.compaction?.trigger === 'auto',
    );
    expect(autoCheckpoints.length).toBeGreaterThanOrEqual(1);

    // transient `data-compaction-status` 不应落盘进 GET .../messages
    expect(JSON.stringify(finalFrames).includes('data-compaction-status')).toBe(
      false,
    );

    // 自动压缩前的原始消息逐条完整保留
    expect(preCompactionSnapshot).toBeDefined();
    for (const prev of preCompactionSnapshot ?? []) {
      const matched = finalFrames.find(
        (frame) => frame.message.id === prev.message.id,
      );
      expect(matched).toBeDefined();
      expect(matched?.message.parts).toEqual(prev.message.parts);
    }

    // 账本直查也包含同样的 auto 检查点
    const ledgerEntries = await createChatPersistence(harness.db).ledger.read(
      conversationId,
    );
    expect(
      ledgerEntries.some((entry) => {
        const parsed = ledgerMessageSchema.safeParse(entry.message);
        return (
          parsed.success &&
          parsed.data.role === 'user' &&
          parsed.data.metadata?.compaction?.trigger === 'auto'
        );
      }),
    ).toBe(true);
  }, 30_000);
});
