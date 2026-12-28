import { createNodeWebSocket } from '@hono/node-ws';
import { swaggerUI } from '@hono/swagger-ui';
import { OpenAPIHono } from '@hono/zod-openapi';
import { createChatWsApp } from '@runko-chat/shared/routes/chat-ws';
import { createExampleRoutes } from '@runko-chat/shared/routes/example';
import { cors } from 'hono/cors';

import { createChatPersistence } from './agent/persistence.js';
import { db } from './db/instance.js';
import { requireAuth } from './middleware/auth.js';
import { authApp } from './routes/auth.js';
import {
  chatApp,
  chatRuntime,
  nodeOffline,
  takeoverApp,
} from './routes/chat.js';
import { consoleApp } from './routes/console.js';
import { githubRoutes } from './routes/github.js';
import { pushApp } from './routes/push.js';

const app = new OpenAPIHono();

/**
 * WebSocket 的升级发生在 HTTP 服务器那一层，所以要在这里把它造出来、再由 `index.ts` 在
 * `serve()` 之后注进去。**顺序是硬的**：`createNodeWebSocket` 要先拿到 app 的引用，
 * 之后才轮到把 WebSocket 路由挂上去。
 */
const { upgradeWebSocket, injectWebSocket } = createNodeWebSocket({ app });

export { injectWebSocket };

// CORS for client dev server. Derived from CLIENT_URL, falling back to
// CLIENT_PORT (matches vite.config.ts's same-named fallback).
const clientUrl =
  process.env.CLIENT_URL ??
  `http://localhost:${process.env.CLIENT_PORT ?? 5173}`;
const corsOrigins = [clientUrl];

app.use(
  '/api/*',
  cors({
    origin: corsOrigins,
    credentials: true,
  }),
);

/**
 * [节点下线](../../../docs/terms.md)闸门：挂在一切路由之前，WebSocket 升级、`/health` 与节点间的「请接手」
 * 都在它后面。节点下线后，浏览器来的请求回 503，nginx 换节点重试。别的节点转发来的请求（含「请接手」）
 * 放行到交接完成，之后也回 503（docs/host/node/tech/cluster-console.md §4.1）。
 */
app.use('*', nodeOffline.gate);

// 节点间端点：带副本间令牌，不走用户鉴权（`routes/takeover.ts`）。
app.route('/', takeoverApp);

// Mount routes
/**
 * 健康检查。**不鉴权、不碰数据库**：docker 的 healthcheck 与 nginx 用它判断这个副本起没起来，
 * 库连不上时它也该老实说「我在」——那是另一个问题，不该让编排以为整个容器废了。
 */
app.get('/health', (c) => c.json({ ok: true }));

app.route('/', authApp);
const wsSubagents = createChatPersistence(db).subagents;
app.route(
  '/',
  createChatWsApp({
    db,
    runtime: chatRuntime,
    getSubagent: (childConversationId) =>
      wsSubagents?.get(childConversationId) ?? Promise.resolve(undefined),
    authMiddleware: requireAuth,
    upgradeWebSocket,
  }),
);
app.route('/', createExampleRoutes(requireAuth));
app.route('/', chatApp);
app.route('/', githubRoutes);
app.route('/', pushApp);
app.route('/', consoleApp);

// OpenAPI spec + Swagger UI
app.doc31('/doc', {
  openapi: '3.1.0',
  info: { title: 'Hono Mono Starter API', version: '1.0.0' },
});
app.get('/reference', swaggerUI({ url: '/doc' }));

export { app };
