/**
 * 集成测试的公共装配：一套 db + 假沙盒 + `@runko/agent` 运行时 + chat 路由。
 *
 * 迁移到 `@runko/agent` 之后，`createChatApp` 需要的东西比从前多了两样（`runtime` 与
 * 框架的[裁决表](../../../../docs/terms.md)读口），而这两样又都得跟同一个 db、同一个
 * 假沙盒接上——每个测试文件各拼一遍必然漂，所以收在这里。
 */
import type { DrivenSession, SessionFactory } from '@runko/agent';
import type { GithubApp } from '@runko-chat/shared/agent/github-app';
import type { ResolveModelSelection } from '@runko-chat/shared/agent/model';
import type {
  SandboxManager,
  SandboxProviderId,
} from '@runko-chat/shared/agent/sandbox-manager';
import type { Db } from '@runko-chat/shared/agent/store';
import type { LanguageModel } from 'ai';
import type { MiddlewareHandler } from 'hono';
import { createMiddleware } from 'hono/factory';

import { createChatPersistence } from '../../src/agent/persistence.js';
import { createChatRuntime } from '../../src/agent/runtime.js';
import type { ChatNotifier } from '../../src/push/notifier.js';
import { createChatApp } from '../../src/routes/chat.js';
import type { Forwarder } from '../../src/routes/forward.js';
import type { TelemetryStore } from '../../src/telemetry.js';
import { silentLogger } from './silent-logger.js';

type ChatEnv = { Variables: { userId: string } };

export function fakeAuthMiddleware(userId: string): MiddlewareHandler<ChatEnv> {
  return createMiddleware<ChatEnv>(async (c, next) => {
    c.set('userId', userId);
    await next();
  });
}

export const unauthorizedMiddleware: MiddlewareHandler<ChatEnv> =
  createMiddleware<ChatEnv>(async (c) =>
    c.json({ error: 'Unauthorized' }, 401),
  );

export interface BuildChatAppOptions {
  db: Db;
  sandboxManager: SandboxManager;
  resolveModel: (selection?: ResolveModelSelection) => LanguageModel;
  userId?: string;
  authMiddleware?: MiddlewareHandler<ChatEnv>;
  telemetryStore?: TelemetryStore;
  notifier?: ChatNotifier;
  /** 塞一对假的 `stream()`/`toJSON()`，整条轮编排链路零模型跑完。 */
  sessionFactory?: SessionFactory;
  /** 应用层转发；传了才会认转发标记（`x-runko-forwarded`）。 */
  forwarder?: Forwarder;
  /** 建会话核对仓库、起轮签令牌都要用；不传就是生产单例（真环境变量、零测试用途下大多是「未配置」）。 */
  githubApp?: GithubApp;
  /** 这台服务端开了哪几档沙盒。缺省三档全开：测试的假沙盒不看环境变量。 */
  availableProviders?: () => SandboxProviderId[];
}

export function buildChatApp(opts: BuildChatAppOptions) {
  const runtime = createChatRuntime({
    db: opts.db,
    sandboxManager: opts.sandboxManager,
    resolveModel: opts.resolveModel,
    logger: silentLogger,
    ...(opts.telemetryStore !== undefined ?
      { telemetryStore: opts.telemetryStore }
    : {}),
    ...(opts.notifier !== undefined ? { notifier: opts.notifier } : {}),
    ...(opts.sessionFactory !== undefined ?
      { sessionFactory: opts.sessionFactory }
    : {}),
    ...(opts.githubApp !== undefined ? { githubApp: opts.githubApp } : {}),
  });
  const app = createChatApp({
    db: opts.db,
    runtime,
    decisions: createChatPersistence(opts.db).decisions,
    sandboxManager: opts.sandboxManager,
    resolveModel: opts.resolveModel,
    authMiddleware:
      opts.authMiddleware ?? fakeAuthMiddleware(opts.userId ?? 'user-1'),
    ...(opts.telemetryStore !== undefined ?
      { telemetryStore: opts.telemetryStore }
    : {}),
    ...(opts.forwarder !== undefined ? { forwarder: opts.forwarder } : {}),
    ...(opts.githubApp !== undefined ? { githubApp: opts.githubApp } : {}),
    availableProviders:
      opts.availableProviders ?? (() => ['vercel', 'e2b', 'local']),
  });
  return { app, runtime };
}

export type { DrivenSession };
