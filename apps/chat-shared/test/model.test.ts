import { describe, expect, it } from 'vitest';

import {
  hasRealModel,
  ModelConfigError,
  resolveModel,
  resolveModelProvider,
} from '../src/agent/model.js';

describe('model provider resolution', () => {
  it('falls back to demo when nothing is configured', () => {
    expect(resolveModelProvider({})).toBe('demo');
    expect(hasRealModel({})).toBe(false);
    expect(resolveModel({})).toBeDefined();
  });

  it('prefers openai-compatible when baseURL and model are configured', () => {
    const env = {
      OPENAI_COMPATIBLE_BASE_URL: 'http://127.0.0.1:11434/v1',
      OPENAI_COMPATIBLE_MODEL: 'qwen3:30b',
      DEEPSEEK_API_BASE_URL: 'https://api.deepseek.com',
      DEEPSEEK_API_TOKEN: 'sk-test',
    };
    expect(resolveModelProvider(env)).toBe('openai-compatible');
    expect(hasRealModel(env)).toBe(true);
    const model = resolveModel(env);
    expect(typeof model).toBe('object');
    if (typeof model === 'object' && model !== null) {
      expect(model.provider).toBe('openai-compatible.chat');
      expect(model.modelId).toBe('qwen3:30b');
    }
  });

  it('supports RUNKO_MODEL fallback for openai-compatible without API key', () => {
    const env = {
      OPENAI_COMPATIBLE_BASE_URL: 'http://127.0.0.1:11434/v1',
      RUNKO_MODEL: 'qwen3:30b',
    };
    expect(resolveModelProvider(env)).toBe('openai-compatible');
    const model = resolveModel(env);
    expect(typeof model).toBe('object');
    if (typeof model === 'object' && model !== null) {
      expect(model.modelId).toBe('qwen3:30b');
    }
  });

  it('honors explicit RUNKO_PROVIDER=openai-compatible and throws when incomplete', () => {
    const env = { RUNKO_PROVIDER: 'openai-compatible' };
    expect(resolveModelProvider(env)).toBe('openai-compatible');
    expect(hasRealModel(env)).toBe(true);
    expect(() => resolveModel(env)).toThrow(ModelConfigError);
  });

  it('honors explicit RUNKO_PROVIDER=deepseek and throws when incomplete', () => {
    const env = {
      RUNKO_PROVIDER: 'deepseek',
      OPENAI_COMPATIBLE_BASE_URL: 'http://127.0.0.1:11434/v1',
      OPENAI_COMPATIBLE_MODEL: 'qwen3:30b',
    };
    expect(resolveModelProvider(env)).toBe('deepseek');
    expect(() => resolveModel(env)).toThrow(ModelConfigError);
  });

  it('selects deepseek when only deepseek credentials are set', () => {
    const env = {
      DEEPSEEK_API_BASE_URL: 'https://api.deepseek.com',
      DEEPSEEK_API_TOKEN: 'sk-test',
    };
    expect(resolveModelProvider(env)).toBe('deepseek');
    expect(hasRealModel(env)).toBe(true);
    const model = resolveModel(env);
    expect(typeof model).toBe('object');
    if (typeof model === 'object' && model !== null) {
      expect(model.provider).toBe('deepseek.chat');
    }
  });
});
