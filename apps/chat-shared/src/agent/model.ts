import { createDeepSeek } from '@ai-sdk/deepseek';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModel } from 'ai';
import { defaultSettingsMiddleware, wrapLanguageModel } from 'ai';

import type { EnvLike } from '../env.js';
import { processEnv } from '../env.js';
import { createDemoModel } from './demo-model.js';

// 读取配置一律放在函数内部（不在模块加载期读），避免 `generate:openapi` /
// `typecheck` 等仅 import 模块的流程因未配凭证提前失败。
const DEFAULT_MODEL_ID = 'deepseek-v4-pro';
export const DEFAULT_CONTEXT_WINDOW = 128_000;

export type ModelProviderKind = 'deepseek' | 'openai-compatible' | 'demo';

export const REASONING_EFFORTS = ['none', 'low', 'medium', 'high'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export interface ResolveModelSelection {
  model?: string;
  reasoningEffort?: ReasoningEffort;
}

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

function parseModelList(raw: string | undefined): string[] {
  if (raw === undefined || raw.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const models: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    models.push(trimmed);
  }
  return models;
}

function dedupeModels(items: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    if (item === undefined || item.length === 0 || seen.has(item)) {
      continue;
    }
    seen.add(item);
    result.push(item);
  }
  return result;
}

function hasOpenAICompatibleConfig(env: EnvLike): boolean {
  const baseURL = readTrimmed(env, 'OPENAI_COMPATIBLE_BASE_URL');
  const primary =
    readTrimmed(env, 'OPENAI_COMPATIBLE_MODEL') ??
    readTrimmed(env, 'RUNKO_MODEL');
  const extra = parseModelList(
    readTrimmed(env, 'OPENAI_COMPATIBLE_MODELS') ??
      readTrimmed(env, 'RUNKO_MODELS'),
  );
  return baseURL !== undefined && (primary !== undefined || extra.length > 0);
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
 * - 未指定时优先 `openai-compatible`（配齐 baseURL + 至少一个模型 id）→ `deepseek` → `demo`。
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

/** 返回当前提供方允许切换的模型 ID 列表（去重且保序）；`demo` 模式返回空数组。 */
export function resolveAvailableModels(env: EnvLike = processEnv()): string[] {
  const provider = resolveModelProvider(env);
  if (provider === 'demo') {
    return [];
  }
  if (provider === 'openai-compatible') {
    const primary =
      readTrimmed(env, 'OPENAI_COMPATIBLE_MODEL') ??
      readTrimmed(env, 'RUNKO_MODEL');
    const extra = parseModelList(
      readTrimmed(env, 'OPENAI_COMPATIBLE_MODELS') ??
        readTrimmed(env, 'RUNKO_MODELS'),
    );
    return dedupeModels([primary, ...extra]);
  }
  const primary = readTrimmed(env, 'RUNKO_MODEL') ?? DEFAULT_MODEL_ID;
  const extra = parseModelList(readTrimmed(env, 'RUNKO_MODELS'));
  return dedupeModels([primary, ...extra]);
}

/** 返回默认模型 ID；`demo` 模式或未配置任何模型时返回 `undefined`。 */
export function resolveDefaultModelId(
  env: EnvLike = processEnv(),
): string | undefined {
  return resolveAvailableModels(env)[0];
}

/** 配没配真模型。前端据此在会话页上标「演示模型」（`GET /api/chat/config`）。 */
export function hasRealModel(env: EnvLike = processEnv()): boolean {
  return resolveModelProvider(env) !== 'demo';
}

/**
 * 这一轮用哪个模型。未显式指定提供方且没配齐任何凭证时退回
 * [演示模型](../../../../docs/terms.md)，不抛错——零配置可跑是本应用的第一条承诺。
 */
export function resolveModel(
  env: EnvLike = processEnv(),
  selection?: string | ResolveModelSelection,
): LanguageModel {
  const provider = resolveModelProvider(env);
  if (provider === 'demo') {
    return createDemoModel(env);
  }
  const normalized: ResolveModelSelection =
    typeof selection === 'string' ? { model: selection } : (selection ?? {});
  const available = resolveAvailableModels(env);
  const requested = normalized.model?.trim();
  const selectedModelId =
    (
      requested !== undefined &&
      requested.length > 0 &&
      available.includes(requested)
    ) ?
      requested
    : available[0];
  const { reasoningEffort } = normalized;

  if (provider === 'openai-compatible') {
    const baseURL = readTrimmed(env, 'OPENAI_COMPATIBLE_BASE_URL');
    if (baseURL === undefined || selectedModelId === undefined) {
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
    const baseModel = compatible.chatModel(selectedModelId);
    if (reasoningEffort === undefined) {
      return baseModel;
    }
    // 须经 providerOptions 下发 reasoningEffort，否则 @ai-sdk/openai-compatible 会丢弃顶层 reasoning: 'none'。
    return wrapLanguageModel({
      model: baseModel,
      middleware: defaultSettingsMiddleware({
        settings: {
          providerOptions: {
            openaiCompatible: { reasoningEffort },
          },
        },
      }),
    });
  }
  const baseURL = readTrimmed(env, 'DEEPSEEK_API_BASE_URL');
  const apiKey = readTrimmed(env, 'DEEPSEEK_API_TOKEN');
  if (baseURL === undefined || apiKey === undefined) {
    throw new ModelConfigError(
      'DEEPSEEK_API_BASE_URL and DEEPSEEK_API_TOKEN must both be set to use the chat agent (see .env.template).',
    );
  }
  const deepseek = createDeepSeek({ baseURL, apiKey });
  const baseModel = deepseek(selectedModelId ?? DEFAULT_MODEL_ID);
  if (reasoningEffort === undefined) {
    return baseModel;
  }
  const deepseekOptions =
    reasoningEffort === 'none' ?
      { thinking: { type: 'disabled' } }
    : { thinking: { type: 'enabled' }, reasoningEffort };
  return wrapLanguageModel({
    model: baseModel,
    middleware: defaultSettingsMiddleware({
      settings: {
        providerOptions: {
          deepseek: deepseekOptions,
        },
      },
    }),
  });
}
