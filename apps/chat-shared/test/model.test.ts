import { createServer } from 'node:http';

import { streamText } from 'ai';
import { describe, expect, it } from 'vitest';

import {
  hasRealModel,
  ModelConfigError,
  resolveAvailableModels,
  resolveDefaultModelId,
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

  it('sends stream_options.include_usage=true for openai-compatible streaming requests', async () => {
    const capturedBodies: string[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer | string) => {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      });
      req.on('end', () => {
        capturedBodies.push(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          [
            'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1,"model":"qwen3:30b","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}',
            'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1,"model":"qwen3:30b","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":1,"total_tokens":6}}',
            'data: [DONE]',
            '',
          ].join('\n\n'),
        );
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });

    try {
      const address = server.address();
      expect(address).not.toBeNull();
      expect(typeof address).toBe('object');
      if (address === null || typeof address !== 'object') {
        throw new Error('Expected TCP server address');
      }

      const model = resolveModel({
        RUNKO_PROVIDER: 'openai-compatible',
        OPENAI_COMPATIBLE_BASE_URL: `http://127.0.0.1:${String(address.port)}/v1`,
        OPENAI_COMPATIBLE_MODEL: 'qwen3:30b',
      });
      const result = streamText({ model, prompt: 'ping' });
      const text = await result.text;
      expect(text).toBe('ok');
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }

    expect(capturedBodies).toHaveLength(1);
    const parsed: unknown = JSON.parse(capturedBodies[0] ?? '{}');
    expect(parsed).toMatchObject({
      model: 'qwen3:30b',
      stream: true,
      stream_options: { include_usage: true },
    });
  });

  it('parses and deduplicates OPENAI_COMPATIBLE_MODELS and honors valid overrides', () => {
    const env = {
      OPENAI_COMPATIBLE_BASE_URL: 'http://127.0.0.1:11434/v1',
      OPENAI_COMPATIBLE_MODEL: 'qwen3:30b',
      OPENAI_COMPATIBLE_MODELS:
        'qwen3:30b, qwen3.8:27b-mlx , , gemma4:26b-a4b-it-q4_K_M, qwen3.8:27b-mlx',
    };
    expect(resolveModelProvider(env)).toBe('openai-compatible');
    expect(resolveAvailableModels(env)).toEqual([
      'qwen3:30b',
      'qwen3.8:27b-mlx',
      'gemma4:26b-a4b-it-q4_K_M',
    ]);
    expect(resolveDefaultModelId(env)).toBe('qwen3:30b');

    const overridden = resolveModel(env, 'gemma4:26b-a4b-it-q4_K_M');
    expect(typeof overridden).toBe('object');
    if (typeof overridden === 'object' && overridden !== null) {
      expect(overridden.modelId).toBe('gemma4:26b-a4b-it-q4_K_M');
    }

    const fallback = resolveModel(env, 'unknown-model');
    expect(typeof fallback).toBe('object');
    if (typeof fallback === 'object' && fallback !== null) {
      expect(fallback.modelId).toBe('qwen3:30b');
    }
  });

  it('supports OPENAI_COMPATIBLE_MODELS without primary OPENAI_COMPATIBLE_MODEL', () => {
    const env = {
      OPENAI_COMPATIBLE_BASE_URL: 'http://127.0.0.1:11434/v1',
      OPENAI_COMPATIBLE_MODELS: 'qwen3.8:27b-mlx,gemma4:26b-a4b-it-q4_K_M',
    };
    expect(resolveModelProvider(env)).toBe('openai-compatible');
    expect(resolveAvailableModels(env)).toEqual([
      'qwen3.8:27b-mlx',
      'gemma4:26b-a4b-it-q4_K_M',
    ]);
    expect(resolveDefaultModelId(env)).toBe('qwen3.8:27b-mlx');
  });

  it('returns empty available models in demo mode', () => {
    expect(resolveAvailableModels({})).toEqual([]);
    expect(resolveDefaultModelId({})).toBeUndefined();
  });

  it('sends reasoning_effort via providerOptions for openai-compatible streaming requests', async () => {
    const capturedBodies: string[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer | string) => {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      });
      req.on('end', () => {
        capturedBodies.push(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          [
            'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1,"model":"gemma4:26b-a4b-it-q4_K_M","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}',
            'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1,"model":"gemma4:26b-a4b-it-q4_K_M","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":1,"total_tokens":6}}',
            'data: [DONE]',
            '',
          ].join('\n\n'),
        );
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });

    try {
      const address = server.address();
      expect(address).not.toBeNull();
      expect(typeof address).toBe('object');
      if (address === null || typeof address !== 'object') {
        throw new Error('Expected TCP server address');
      }
      const env = {
        RUNKO_PROVIDER: 'openai-compatible',
        OPENAI_COMPATIBLE_BASE_URL: `http://127.0.0.1:${String(address.port)}/v1`,
        OPENAI_COMPATIBLE_MODEL: 'qwen3:30b',
        OPENAI_COMPATIBLE_MODELS: 'qwen3:30b,gemma4:26b-a4b-it-q4_K_M',
      };

      await streamText({
        model: resolveModel(env, {
          model: 'gemma4:26b-a4b-it-q4_K_M',
          reasoningEffort: 'none',
        }),
        prompt: 'ping',
      }).text;
      await streamText({
        model: resolveModel(env, {
          model: 'gemma4:26b-a4b-it-q4_K_M',
          reasoningEffort: 'high',
        }),
        prompt: 'ping',
      }).text;
      await streamText({
        model: resolveModel(env, { model: 'gemma4:26b-a4b-it-q4_K_M' }),
        prompt: 'ping',
      }).text;
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }

    expect(capturedBodies).toHaveLength(3);
    expect(JSON.parse(capturedBodies[0] ?? '{}')).toMatchObject({
      model: 'gemma4:26b-a4b-it-q4_K_M',
      reasoning_effort: 'none',
    });
    expect(JSON.parse(capturedBodies[1] ?? '{}')).toMatchObject({
      model: 'gemma4:26b-a4b-it-q4_K_M',
      reasoning_effort: 'high',
    });
    const omitted: unknown = JSON.parse(capturedBodies[2] ?? '{}');
    expect(omitted).toMatchObject({ model: 'gemma4:26b-a4b-it-q4_K_M' });
    expect(omitted).not.toHaveProperty('reasoning_effort');
  });

  it('wraps deepseek model cleanly when reasoningEffort is specified', () => {
    const env = {
      DEEPSEEK_API_BASE_URL: 'https://api.deepseek.com',
      DEEPSEEK_API_TOKEN: 'sk-test',
    };
    const disabled = resolveModel(env, { reasoningEffort: 'none' });
    const high = resolveModel(env, { reasoningEffort: 'high' });
    expect(typeof disabled).toBe('object');
    expect(typeof high).toBe('object');
  });
});
