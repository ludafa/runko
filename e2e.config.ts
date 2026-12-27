import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { htmlReporter } from '@e2e-dev/html-reporter';
import { web } from '@e2e-dev/web';
import { defineConfig, defineService } from 'e2e';

const REPO_ROOT = path.dirname(fileURLToPath(import.meta.url));
const serverPort = Number(process.env.E2E_SERVER_PORT ?? '4390');
const clientPort = Number(process.env.E2E_CLIENT_PORT ?? '5473');
const apiUrl = `http://localhost:${String(serverPort)}`;
const clientUrl = `http://localhost:${String(clientPort)}`;

function tailFile(filePath: string, maxLines = 40): string {
  try {
    const content = readFileSync(filePath, 'utf8');
    const lines = content.split(/\r?\n/).slice(-maxLines);
    return lines.join('\n').trim();
  } catch {
    return '(log unavailable)';
  }
}

async function waitForHealth(
  url: string,
  childExited: () => number | string | undefined,
  logPath: string,
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    const exited = childExited();
    if (exited !== undefined) {
      throw new Error(
        `API server exited early (${String(exited)}).\n${tailFile(logPath)}`,
      );
    }
    try {
      const response = await fetch(url, { signal });
      if (response.ok) {
        return;
      }
    } catch {
      // Server may still be starting up; retry until ready or aborted.
    }
    await delay(250, undefined, { signal });
  }
  throw new Error(
    `Timed out waiting for API health check at ${url}.\n${tailFile(logPath)}`,
  );
}

const api = defineService({
  startupTimeout: 60_000,
  shutdownTimeout: 15_000,
  async *start({ signal }) {
    const logsDir = path.join(REPO_ROOT, '.e2e/logs');
    mkdirSync(logsDir, { recursive: true });
    const logPath = path.join(logsDir, 'api.log');
    const logStream = createWriteStream(logPath, { flags: 'a' });

    const child = spawn(
      'pnpm',
      [
        '--filter',
        '@runko-chat/node-server',
        'exec',
        'tsx',
        path.join(REPO_ROOT, 'e2e/start-api-server.ts'),
      ],
      {
        cwd: REPO_ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          SERVER_PORT: String(serverPort),
          CLIENT_PORT: String(clientPort),
          SERVER_URL: apiUrl,
          CLIENT_URL: clientUrl,
        },
      },
    );

    child.stdout.pipe(logStream);
    child.stderr.pipe(logStream);

    let exitInfo: number | string | undefined;
    const exitPromise = new Promise<void>((resolve) => {
      child.once('error', (error) => {
        exitInfo = error.message;
        resolve();
      });
      child.once('exit', (code, exitSignal) => {
        exitInfo = code ?? exitSignal ?? 'unknown';
        resolve();
      });
    });

    try {
      await waitForHealth(
        `${apiUrl}/health`,
        () => exitInfo,
        logPath,
        signal,
      );
      yield { url: apiUrl, port: serverPort };
    } finally {
      if (exitInfo === undefined && !child.killed) {
        child.kill('SIGTERM');
        await Promise.race([
          exitPromise,
          delay(5_000).then(() => {
            if (exitInfo === undefined && !child.killed) {
              child.kill('SIGKILL');
            }
          }),
        ]);
        await exitPromise;
      }
      logStream.end();
    }
  },
});

export default defineConfig({
  projectId: 'runko',
  tests: 'e2e/**/*.e2e.test.ts',
  services: { api },
  targets: [
    {
      name: 'web',
      engine: web({
        viewport: { width: 1280, height: 800 },
        screencast: { size: { width: 1280, height: 800 }, quality: 90 },
        reducedMotion: 'reduce',
      }),
      app: {
        url: clientUrl,
        readyUrl: `${clientUrl}/`,
        identity: 'runko-chat-web',
        command: {
          executable: 'pnpm',
          args: [
            '--filter',
            '@runko-chat/web',
            'exec',
            'vite',
            '--host',
            'localhost',
            '--port',
            String(clientPort),
            '--strictPort',
          ],
          env: ({ services }) => ({
            SERVER_PORT: String(services.api.port),
            CLIENT_PORT: String(clientPort),
            SERVER_URL: services.api.url,
            CLIENT_URL: clientUrl,
          }),
          log: '.e2e/logs/app.log',
          startupTimeout: 60_000,
        },
      },
    },
  ],
  reporters: ['list', htmlReporter({ media: 'embed' })],
  video: 'retain-on-failure',
  timeout: 240_000,
  actionTimeout: 30_000,
  workers: 1,
});
