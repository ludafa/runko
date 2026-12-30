#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

function parsePort(raw) {
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0 || num > 65535) {
    throw new Error(`Invalid port value: ${raw}`);
  }
  return num;
}

function reserveFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close(() => reject(new Error('Failed to allocate TCP port')));
        return;
      }
      const { port } = address;
      server.close((err) => {
        if (err !== undefined && err !== null) {
          reject(err);
        } else {
          resolve(port);
        }
      });
    });
  });
}

function ensureSharedBuilt() {
  const sharedEntry = path.join(REPO_ROOT, 'apps/chat-shared/dist/index.js');
  if (process.env.E2E_BUILD_SHARED === '1' || !existsSync(sharedEntry)) {
    process.stdout.write('[e2e] Building @runko-chat/shared...\n');
    const res = spawnSync(
      'pnpm',
      ['--filter', '@runko-chat/shared', 'run', 'build'],
      { cwd: REPO_ROOT, stdio: 'inherit' },
    );
    if (res.status !== 0) {
      throw new Error('@runko-chat/shared build failed');
    }
  }
}

async function checkOllamaReady(baseUrlV1, model) {
  const baseUrl = baseUrlV1.replace(/\/v1\/?$/, '');
  const tagsUrl = `${baseUrl}/api/tags`;
  let response;
  try {
    response = await fetch(tagsUrl, { signal: AbortSignal.timeout(5_000) });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Ollama is not reachable at ${tagsUrl} (${msg}). Start Ollama or run with E2E_MODEL_MODE=demo.`,
      { cause: err },
    );
  }
  if (!response.ok) {
    throw new Error(
      `Ollama health check returned HTTP ${String(response.status)} from ${tagsUrl}.`,
    );
  }
  const body = await response.json();
  const names = Array.isArray(body?.models)
    ? body.models
        .map((entry) => (typeof entry?.name === 'string' ? entry.name : ''))
        .filter((name) => name.length > 0)
    : [];
  const hasModel = names.some(
    (name) => name === model || (!model.includes(':') && name === `${model}:latest`),
  );
  if (!hasModel) {
    throw new Error(
      `Ollama model "${model}" is not installed at ${baseUrl}. Installed models: ${names.join(', ') || '(none)'}.`,
    );
  }
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0] ?? 'run';
  const modelMode = process.env.E2E_MODEL_MODE?.trim() || 'ollama';
  const ollamaBaseUrl =
    process.env.E2E_OLLAMA_BASE_URL?.trim() || 'http://127.0.0.1:11434/v1';
  const ollamaModel =
    process.env.E2E_OLLAMA_MODEL?.trim() || 'qwen4:35b-a3b-dflash2-nvfp4';
  const contextWindow = process.env.E2E_CONTEXT_WINDOW?.trim() || '36000';

  if (command === 'run') {
    ensureSharedBuilt();
    if (modelMode === 'ollama') {
      await checkOllamaReady(ollamaBaseUrl, ollamaModel);
    }
  }

  let serverPort = parsePort(process.env.E2E_SERVER_PORT);
  if (serverPort === undefined) {
    serverPort = await reserveFreePort();
  }
  let clientPort = parsePort(process.env.E2E_CLIENT_PORT);
  if (clientPort === undefined) {
    clientPort = await reserveFreePort();
    while (clientPort === serverPort) {
      clientPort = await reserveFreePort();
    }
  }

  let dbPath = process.env.E2E_DATABASE_PATH?.trim();
  let ownedTempDir;
  if (dbPath === undefined || dbPath.length === 0) {
    ownedTempDir = mkdtempSync(path.join(os.tmpdir(), 'runko-e2e-'));
    dbPath = path.join(ownedTempDir, 'runko-e2e.db');
  }

  if (command === 'run') {
    const modelLabel =
      modelMode === 'demo' ? 'demo (built-in)' : `ollama (${ollamaModel})`;
    process.stdout.write(
      [
        '[e2e] Isolated environment:',
        `  API port:       ${String(serverPort)}`,
        `  Web port:       ${String(clientPort)}`,
        `  SQLite DB:      ${dbPath}`,
        `  Model:          ${modelLabel}`,
        `  Context window: ${contextWindow}`,
        '',
      ].join('\n'),
    );
  }

  const child = spawn('pnpm', ['exec', 'e2e', ...args], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env: {
      ...process.env,
      E2E_SERVER_PORT: String(serverPort),
      E2E_CLIENT_PORT: String(clientPort),
      E2E_DATABASE_PATH: dbPath,
      E2E_MODEL_MODE: modelMode,
      E2E_OLLAMA_BASE_URL: ollamaBaseUrl,
      E2E_OLLAMA_MODEL: ollamaModel,
      E2E_CONTEXT_WINDOW: contextWindow,
      E2E_TELEMETRY_DISABLED: '1',
      E2E_UPDATE_CHECK_DISABLED: '1',
    },
  });

  const forwardSignal = (signal) => {
    if (!child.killed) {
      child.kill(signal);
    }
  };
  const onSigTerm = () => forwardSignal('SIGTERM');
  const onSigInt = () => forwardSignal('SIGINT');
  process.on('SIGTERM', onSigTerm);
  process.on('SIGINT', onSigInt);

  try {
    const code = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (exitCode, signal) => {
        if (exitCode !== null) {
          resolve(exitCode);
        } else {
          resolve(signal !== null ? 1 : 0);
        }
      });
    });
    process.exitCode = code;
  } finally {
    process.off('SIGTERM', onSigTerm);
    process.off('SIGINT', onSigInt);
    if (ownedTempDir !== undefined) {
      rmSync(ownedTempDir, { recursive: true, force: true });
    }
  }
}

await main();
