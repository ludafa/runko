import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const SERVER_DIR = path.join(REPO_ROOT, 'apps/node-server');

function resolveDatabasePath(): {
  dbPath: string;
  ownedTempDir: string | undefined;
} {
  const explicit = process.env.E2E_DATABASE_PATH?.trim();
  if (explicit !== undefined && explicit.length > 0) {
    return { dbPath: explicit, ownedTempDir: undefined };
  }
  const dir = mkdtempSync(path.join(os.tmpdir(), 'runko-e2e-db-'));
  return { dbPath: path.join(dir, 'runko-e2e.db'), ownedTempDir: dir };
}

function buildModelEnv(): Record<string, string> {
  const mode = process.env.E2E_MODEL_MODE?.trim() || 'ollama';
  const contextWindow = process.env.E2E_CONTEXT_WINDOW?.trim() || '36000';
  if (mode === 'demo') {
    return {
      RUNKO_PROVIDER: '',
      OPENAI_COMPATIBLE_BASE_URL: '',
      OPENAI_COMPATIBLE_API_KEY: '',
      OPENAI_COMPATIBLE_MODEL: '',
      DEEPSEEK_API_BASE_URL: '',
      DEEPSEEK_API_TOKEN: '',
      RUNKO_MODEL: '',
      RUNKO_CONTEXT_WINDOW: contextWindow,
    };
  }
  return {
    RUNKO_PROVIDER: 'openai-compatible',
    OPENAI_COMPATIBLE_BASE_URL:
      process.env.E2E_OLLAMA_BASE_URL?.trim() || 'http://127.0.0.1:11434/v1',
    OPENAI_COMPATIBLE_API_KEY: 'ollama',
    OPENAI_COMPATIBLE_MODEL:
      process.env.E2E_OLLAMA_MODEL?.trim() || 'qwen4:35b-a3b-dflash2-nvfp4',
    DEEPSEEK_API_BASE_URL: '',
    DEEPSEEK_API_TOKEN: '',
    RUNKO_MODEL: '',
    RUNKO_CONTEXT_WINDOW: contextWindow,
  };
}

function buildSubagentEnv(): Record<string, string> {
  const defaultSubagents =
    process.env.E2E_DEFAULT_SUBAGENTS?.trim() ||
    process.env.RUNKO_DEFAULT_SUBAGENTS?.trim() ||
    '';
  const maxDepth =
    process.env.E2E_SUBAGENT_MAX_DEPTH?.trim() ||
    process.env.RUNKO_SUBAGENT_MAX_DEPTH?.trim() ||
    '';
  const maxConcurrent =
    process.env.E2E_SUBAGENT_MAX_CONCURRENT?.trim() ||
    process.env.RUNKO_SUBAGENT_MAX_CONCURRENT?.trim() ||
    '';
  const demoDelayMs =
    process.env.E2E_DEMO_DELAY_MS?.trim() ||
    process.env.CHAT_DEMO_DELAY_MS?.trim() ||
    '';

  const env: Record<string, string> = {
    // 默认置空，确保 T0 未配置场景不会意外继承宿主 shell 的开启开关。
    RUNKO_DEFAULT_SUBAGENTS: defaultSubagents,
  };
  if (maxDepth.length > 0) {
    env.RUNKO_SUBAGENT_MAX_DEPTH = maxDepth;
  }
  if (maxConcurrent.length > 0) {
    env.RUNKO_SUBAGENT_MAX_CONCURRENT = maxConcurrent;
  }
  if (demoDelayMs.length > 0) {
    env.CHAT_DEMO_DELAY_MS = demoDelayMs;
  }
  return env;
}

async function main(): Promise<void> {
  const { dbPath, ownedTempDir } = resolveDatabasePath();
  const serverPort = process.env.SERVER_PORT?.trim() || '4390';
  const clientPort = process.env.CLIENT_PORT?.trim() || '5473';
  const serverUrl = process.env.SERVER_URL?.trim() || `http://localhost:${serverPort}`;
  const clientUrl = process.env.CLIENT_URL?.trim() || `http://localhost:${clientPort}`;

  // 不传 --env-file，且显式清空外部云密钥，确保隔离跑在临时 SQLite + 本地沙盒。
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    DATABASE_URL: '',
    DATABASE_PATH: dbPath,
    SERVER_PORT: serverPort,
    CLIENT_PORT: clientPort,
    SERVER_URL: serverUrl,
    CLIENT_URL: clientUrl,
    BETTER_AUTH_SECRET:
      process.env.BETTER_AUTH_SECRET?.trim() ||
      'e2e-local-secret-for-better-auth-32-chars',
    SHUTDOWN_TIMEOUT_MS: '3000',
    DEV_AUTO_LOGIN: '',
    CHAT_APPROVAL_MODE: process.env.E2E_APPROVAL_MODE?.trim() || 'off',
    E2B_API_KEY: '',
    E2B_API_URL: '',
    E2B_SANDBOX_URL: '',
    VERCEL_TOKEN: '',
    VERCEL_OIDC_TOKEN: '',
    GITHUB_CLIENT_ID: '',
    GITHUB_CLIENT_SECRET: '',
    GITHUB_APP_ID: '',
    GITHUB_APP_PRIVATE_KEY: '',
    EXA_API_KEY: '',
    REDIS_URL: '',
    ...buildModelEnv(),
    ...buildSubagentEnv(),
  };

  const child = spawn(
    process.execPath,
    ['--import', 'tsx', 'src/index.ts'],
    {
      cwd: SERVER_DIR,
      stdio: 'inherit',
      env: childEnv,
    },
  );

  const forwardSignal = (signal: NodeJS.Signals): void => {
    if (!child.killed) {
      child.kill(signal);
    }
  };
  const onSigTerm = (): void => forwardSignal('SIGTERM');
  const onSigInt = (): void => forwardSignal('SIGINT');
  process.on('SIGTERM', onSigTerm);
  process.on('SIGINT', onSigInt);

  try {
    const code = await new Promise<number>((resolve, reject) => {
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
