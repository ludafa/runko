/**
 * composer 当前选中的模型 ID 与思考强度 —— 存在这台设备上（`localStorage`），
 * 切标签或刷新后保留偏好；若服务端已不再允许该模型，由 `resolveEffectiveModel`
 * 回落到服务端默认值。
 */
import { useSyncExternalStore } from 'react';

import type { ReasoningEffort } from './schema';

export type ReasoningEffortChoice = 'auto' | ReasoningEffort;

const MODEL_STORAGE_KEY = 'runko:chat-model';
const REASONING_STORAGE_KEY = 'runko:chat-reasoning-effort';

const modelListeners = new Set<() => void>();
const reasoningListeners = new Set<() => void>();

export function getSelectedChatModel(): string | undefined {
  try {
    const stored = window.localStorage.getItem(MODEL_STORAGE_KEY)?.trim();
    return stored !== undefined && stored.length > 0 ? stored : undefined;
  } catch {
    return undefined;
  }
}

export function setSelectedChatModel(model: string): void {
  const trimmed = model.trim();
  if (trimmed.length === 0) {
    return;
  }
  try {
    window.localStorage.setItem(MODEL_STORAGE_KEY, trimmed);
  } catch {
    // 隐私模式或禁用存储时仅在当前渲染周期内失效，不抛出中断交互。
  }
  for (const listener of [...modelListeners]) {
    listener();
  }
}

export function subscribeSelectedChatModel(listener: () => void): () => void {
  modelListeners.add(listener);
  return () => {
    modelListeners.delete(listener);
  };
}

export function useSelectedChatModel(): string | undefined {
  return useSyncExternalStore(
    subscribeSelectedChatModel,
    getSelectedChatModel,
    () => undefined,
  );
}

/** 按「本地偏好 → 服务端默认 → 列表首项」解析当前真正生效的模型 ID。 */
export function resolveEffectiveModel(
  preferred: string | undefined,
  available: readonly string[],
  fallback: string | undefined,
): string | undefined {
  if (available.length === 0) {
    return undefined;
  }
  if (preferred !== undefined && available.includes(preferred)) {
    return preferred;
  }
  if (fallback !== undefined && available.includes(fallback)) {
    return fallback;
  }
  return available[0];
}

function isReasoningEffortChoice(
  value: string | null | undefined,
): value is ReasoningEffortChoice {
  return (
    value === 'auto' ||
    value === 'none' ||
    value === 'low' ||
    value === 'medium' ||
    value === 'high'
  );
}

export function getSelectedReasoningEffort(): ReasoningEffortChoice {
  try {
    const stored = window.localStorage.getItem(REASONING_STORAGE_KEY)?.trim();
    return isReasoningEffortChoice(stored) ? stored : 'auto';
  } catch {
    return 'auto';
  }
}

export function setSelectedReasoningEffort(
  effort: ReasoningEffortChoice,
): void {
  try {
    window.localStorage.setItem(REASONING_STORAGE_KEY, effort);
  } catch {
    // 隐私模式或禁用存储时仅在当前渲染周期内失效，不抛出中断交互。
  }
  for (const listener of [...reasoningListeners]) {
    listener();
  }
}

export function subscribeSelectedReasoningEffort(
  listener: () => void,
): () => void {
  reasoningListeners.add(listener);
  return () => {
    reasoningListeners.delete(listener);
  };
}

export function useSelectedReasoningEffort(): ReasoningEffortChoice {
  return useSyncExternalStore(
    subscribeSelectedReasoningEffort,
    getSelectedReasoningEffort,
    () => 'auto',
  );
}

/** 将界面选项转为接口字段；`'auto'` 不显式下发，交由模型或服务端默认值决定。 */
export function toWireReasoningEffort(
  choice: ReasoningEffortChoice,
): ReasoningEffort | undefined {
  return choice === 'auto' ? undefined : choice;
}
