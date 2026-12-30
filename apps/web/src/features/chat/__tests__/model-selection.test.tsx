import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { MessageComposer } from '../components/message-composer';
import {
  resolveEffectiveModel,
  toWireReasoningEffort,
} from '../model-selection';

describe('resolveEffectiveModel', () => {
  it('按本地偏好 → 服务端默认 → 列表首项解析，并过滤已失效模型', () => {
    const models = ['qwen3:30b', 'qwen3.8:27b-mlx', 'gemma4:26b-a4b-it-q4_K_M'];
    expect(resolveEffectiveModel('qwen3.8:27b-mlx', models, 'qwen3:30b')).toBe(
      'qwen3.8:27b-mlx',
    );
    expect(
      resolveEffectiveModel(
        'deleted-model',
        models,
        'gemma4:26b-a4b-it-q4_K_M',
      ),
    ).toBe('gemma4:26b-a4b-it-q4_K_M');
    expect(resolveEffectiveModel(undefined, models, undefined)).toBe(
      'qwen3:30b',
    );
    expect(resolveEffectiveModel('qwen3:30b', [], 'qwen3:30b')).toBeUndefined();
  });
});

describe('toWireReasoningEffort', () => {
  it('auto 映射为 undefined，其余档位原样透传', () => {
    expect(toWireReasoningEffort('auto')).toBeUndefined();
    expect(toWireReasoningEffort('none')).toBe('none');
    expect(toWireReasoningEffort('low')).toBe('low');
    expect(toWireReasoningEffort('medium')).toBe('medium');
    expect(toWireReasoningEffort('high')).toBe('high');
  });
});

describe('MessageComposer 模型与思考强度选择器', () => {
  it('未配置可选模型列表时不渲染选择器', () => {
    render(
      <MessageComposer
        onSend={vi.fn()}
        onStop={vi.fn()}
        streaming={false}
        availableModels={[]}
        reasoningEffort="auto"
        onSelectReasoningEffort={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('model-selector')).not.toBeInTheDocument();
    expect(
      screen.queryByTestId('reasoning-effort-selector'),
    ).not.toBeInTheDocument();
  });

  it('展示可用模型并回调 onSelectModel', async () => {
    const user = userEvent.setup();
    const onSelectModel = vi.fn();
    render(
      <MessageComposer
        onSend={vi.fn()}
        onStop={vi.fn()}
        streaming={false}
        availableModels={[
          'qwen3:30b',
          'qwen3.8:27b-mlx',
          'gemma4:26b-a4b-it-q4_K_M',
        ]}
        selectedModel="qwen3:30b"
        onSelectModel={onSelectModel}
      />,
    );

    const trigger = screen.getByTestId('model-selector');
    expect(trigger).toHaveTextContent('qwen3:30b');

    await user.click(trigger);
    await user.click(
      await screen.findByRole('option', { name: 'gemma4:26b-a4b-it-q4_K_M' }),
    );
    expect(onSelectModel).toHaveBeenCalledWith('gemma4:26b-a4b-it-q4_K_M');
  });

  it('展示思考强度选项并回调 onSelectReasoningEffort', async () => {
    const user = userEvent.setup();
    const onSelectReasoningEffort = vi.fn();
    render(
      <MessageComposer
        onSend={vi.fn()}
        onStop={vi.fn()}
        streaming={false}
        availableModels={['qwen3:30b']}
        selectedModel="qwen3:30b"
        onSelectModel={vi.fn()}
        reasoningEffort="auto"
        onSelectReasoningEffort={onSelectReasoningEffort}
      />,
    );

    const trigger = screen.getByTestId('reasoning-effort-selector');
    expect(trigger).toHaveTextContent('思考 · 默认');

    await user.click(trigger);
    await user.click(await screen.findByRole('option', { name: '思考 · 高' }));
    expect(onSelectReasoningEffort).toHaveBeenCalledWith('high');
  });
});
