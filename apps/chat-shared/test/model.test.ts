import { createServer } from 'node:http';

import { streamText } from 'ai';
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
});
