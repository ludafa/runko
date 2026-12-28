import { createDeepSeek } from '@ai-sdk/deepseek';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModel } from 'ai';

import type { EnvLike } from '../env.js';
import { processEnv } from '../env.js';
import { createDemoModel } from './demo-model.js';

// 读取配置一律放在函数内部（不在模块加载期读），避免 `generate:openapi` /
// `typecheck` 等仅 import 模块的流程因未配凭证提前失败。
const DEFAULT_MODEL_ID = 'deepseek-v4-pro';
export const DEFAULT_CONTEXT_WINDOW = 128_000;

export type ModelProviderKind = 'deepseek' | 'openai-compatible' | 'demo';

/**
 * 解析当前模型上下文窗口大小（token）。配了正整数 `RUNKO_CONTEXT_WINDOW` 就用它，
 * 否则回落到默认 `128_000`（包含演示模型，让自动压缩阈值开箱可用且不干扰短对话）。
 */
export function resolveModelContextWindow(env: EnvLike = processEnv()): number {
  const raw = env.RUNKO_CONTEXT_WINDOW?.trim();
  if (raw !== undefined && /^\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return DEFAULT_CONTEXT_WINDOW;
}

export class ModelConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelConfigError';
  }
}

function readTrimmed(env: EnvLike, key: string): string | undefined {
  const value = env[key]?.trim();
  return value === undefined || value.length === 0 ? undefined : value;
}

function hasOpenAICompatibleConfig(env: EnvLike): boolean {
  const baseURL = readTrimmed(env, 'OPENAI_COMPATIBLE_BASE_URL');
  const modelId =
    readTrimmed(env, 'OPENAI_COMPATIBLE_MODEL') ??
    readTrimmed(env, 'RUNKO_MODEL');
  return baseURL !== undefined && modelId !== undefined;
}

function hasDeepSeekConfig(env: EnvLike): boolean {
  return (
    readTrimmed(env, 'DEEPSEEK_API_BASE_URL') !== undefined &&
    readTrimmed(env, 'DEEPSEEK_API_TOKEN') !== undefined
  );
}

/**
 * 解析当前启用的模型提供方：
 * - 显式指定 `RUNKO_PROVIDER` 时严格按它走（缺配置在 `resolveModel` 抛 `ModelConfigError`）；
 * - 未指定时优先 `openai-compatible`（配齐 baseURL + 模型 id）→ `deepseek` → `demo`。
 */
export function resolveModelProvider(
  env: EnvLike = processEnv(),
): ModelProviderKind {
  const explicit = readTrimmed(env, 'RUNKO_PROVIDER')?.toLowerCase();
  if (explicit === 'openai-compatible') {
    return 'openai-compatible';
  }
  if (explicit === 'deepseek') {
    return 'deepseek';
  }
  if (hasOpenAICompatibleConfig(env)) {
    return 'openai-compatible';
  }
  if (hasDeepSeekConfig(env)) {
    return 'deepseek';
  }
  return 'demo';
}

/** 配没配真模型。前端据此在会话页上标「演示模型」（`GET /api/chat/config`）。 */
export function hasRealModel(env: EnvLike = processEnv()): boolean {
  return resolveModelProvider(env) !== 'demo';
}

/**
 * 这一轮用哪个模型。未显式指定提供方且没配齐任何凭证时退回
 * [演示模型](../../../../docs/terms.md)，不抛错——零配置可跑是本应用的第一条承诺。
 */
export function resolveModel(env: EnvLike = processEnv()): LanguageModel {
  const provider = resolveModelProvider(env);
  if (provider === 'demo') {
    return createDemoModel(env);
  }
  if (provider === 'openai-compatible') {
    const baseURL = readTrimmed(env, 'OPENAI_COMPATIBLE_BASE_URL');
    const modelId =
      readTrimmed(env, 'OPENAI_COMPATIBLE_MODEL') ??
      readTrimmed(env, 'RUNKO_MODEL');
    if (baseURL === undefined || modelId === undefined) {
      throw new ModelConfigError(
        'OPENAI_COMPATIBLE_BASE_URL and OPENAI_COMPATIBLE_MODEL (or RUNKO_MODEL) must be set when RUNKO_PROVIDER=openai-compatible.',
      );
    }
    const apiKey = readTrimmed(env, 'OPENAI_COMPATIBLE_API_KEY');
    const compatible = createOpenAICompatible({
      name: 'openai-compatible',
      baseURL,
      // 流式响应需显式开启 includeUsage，否则服务端不下发 stream_options.include_usage，用量统计为空。
      includeUsage: true,
      ...(apiKey !== undefined ? { apiKey } : {}),
    });
    return compatible.chatModel(modelId);
  }
  const baseURL = readTrimmed(env, 'DEEPSEEK_API_BASE_URL');
  const apiKey = readTrimmed(env, 'DEEPSEEK_API_TOKEN');
  if (baseURL === undefined || apiKey === undefined) {
    throw new ModelConfigError(
      'DEEPSEEK_API_BASE_URL and DEEPSEEK_API_TOKEN must both be set to use the chat agent (see .env.template).',
    );
  }
  const deepseek = createDeepSeek({ baseURL, apiKey });
  const modelId = readTrimmed(env, 'RUNKO_MODEL') ?? DEFAULT_MODEL_ID;
  return deepseek(modelId);
}
