/**
 * 上下文压缩（compaction）的公开与内部类型定义。
 *
 * 设计见 docs/logic/engine/tech/compaction.md §7。
 */
import type { LanguageModel } from "ai";
import type { JsonValue, RunkoFS, Tool } from "../types.js";
import type { CompactionMetadata, RunkoUIMessage } from "../state.js";

export type CompactionTrigger = CompactionMetadata["trigger"];

export interface CompactionRehydrateConfig {
  /** 是否确定性补回当前任务计划（PlanStore / 最新 data-plan-update）。默认 true。 */
  plan?: boolean;
  /** 是否补回被覆盖跨度内已成功加载的 skill 清单。默认 true。 */
  skills?: boolean;
  /** 近期接触文件水合档位：`"paths"`（默认）只列路径，`"content"` 按预算重读正文并同步 readState，`false` 关闭。 */
  recentFiles?: "paths" | "content" | false;
  /** 近期文件最多取几个。默认 5。 */
  maxRecentFiles?: number;
  /** `"content"` 模式下的文件正文总 token 预算。默认 16_000。 */
  maxRehydrateFileTokens?: number;
}

export interface CompactionStrategyInput {
  model: LanguageModel;
  system: string | undefined;
  /** 本次要被摘要覆盖的活跃消息前缀（尚未转为 ModelMessage，便于策略自行决定裁剪/重试）。 */
  messages: readonly RunkoUIMessage[];
  /** 主轮完整工具表；默认 Fork 策略保留它们并传 `toolChoice: "none"` 以保住前缀缓存。 */
  tools: Record<string, Tool>;
  trigger: CompactionTrigger;
  /** 手动触发时的附加引导指令。 */
  instructions?: string;
  /** 覆盖默认总结提示词模板。 */
  prompt?: string;
  maxOutputTokens?: number;
  signal?: AbortSignal;
}

export interface CompactionStrategyOutput {
  summary: string;
  /** 预留给服务商原生压缩（如远端加密状态块）的不透明载体。 */
  providerState?: JsonValue;
}

/** 策略扩展位：允许接入服务商原生压缩接口。 */
export interface CompactionStrategy {
  readonly id: string;
  compact(input: CompactionStrategyInput): Promise<CompactionStrategyOutput>;
}

export interface CompactionConfig {
  /** 目标模型的总上下文窗口 token 数；未传时回落 `AgentDefinition.maxContextTokens`。 */
  contextWindow?: number;
  /** `"auto"`（默认：自动 + 手动）、`"manual"`（仅手动）、`false`（关闭）。 */
  mode?: "auto" | "manual" | false;
  /** 直接指定触发压缩的绝对 token 阈值。 */
  triggerTokens?: number;
  /** 相对有效窗口的触发比例。默认 0.8。 */
  triggerRatio?: number;
  /** 计算有效窗口时为输出预留的 token 数。默认 `maxOutputTokens ?? 16_384`。 */
  reservedOutputTokens?: number;
  /** 在触发比例之外再留的安全缓冲 token 数。默认 16_000。 */
  safetyBufferTokens?: number;
  /** 保留尾巴的 token 预算；设为 0 做全量摘要。默认 16_000。 */
  keepRecentTokens?: number;
  /** 覆盖摘要模型；缺省复用 `agent.model` 以吃满前缀缓存。 */
  model?: LanguageModel;
  /** 覆盖默认结构化六段总结提示词。 */
  prompt?: string;
  /** 真实模型调用撞上下文超限时，是否自动回滚并触发溢出兜底压缩重试。默认 true。 */
  reactiveOnOverflow?: boolean;
  /** 连续压缩失败多少次后熔断自动压缩。默认 3。 */
  maxConsecutiveFailures?: number;
  /** 确定性上下文水合配置。 */
  rehydrate?: CompactionRehydrateConfig;
  /** 自定义压缩策略（缺省走默认 Fork 摘要策略）。 */
  strategy?: CompactionStrategy;
}

export interface CompactOptions {
  /** 手动压缩时的引导指令（写入提示词并存档进 metadata 供展示）。 */
  instructions?: string;
  signal?: AbortSignal;
}

export interface CompactionResult {
  /** 是否实际生成并写入了新的 compaction 检查点。 */
  compacted: boolean;
  /** 生成的检查点消息（`compacted === true` 时存在）。 */
  entry?: RunkoUIMessage;
  tokensBefore: number;
  tokensAfter: number;
  summarizedMessageCount: number;
  durationMs: number;
}

/** 压缩生命周期事件；字段对齐 docs/architecture/tech/observability.md。 */
export interface CompactionEvent {
  phase: "started" | "completed" | "failed";
  compactionId: string;
  trigger: CompactionTrigger;
  tokensBefore?: number;
  tokensAfter?: number;
  summarizedMessageCount?: number;
  durationMs?: number;
  message?: string;
  circuitBreakerTripped?: boolean;
}

/** 跨轮持久的熔断与收敛防抖状态（归属 Session）。 */
export interface CompactionLoopState {
  consecutiveFailures: number;
  /** 若某次自动压缩后仍高于触发阈值，记录当时的 tokensAfter，增长达标前暂停再次自动触发。 */
  blockedUntilGrowthTokens: number | undefined;
}

export function createCompactionLoopState(): CompactionLoopState {
  return {
    consecutiveFailures: 0,
    blockedUntilGrowthTokens: undefined,
  };
}

export interface RehydratedSubagent {
  agentId: string;
  agentName: string;
  status: string;
}

export interface RehydrateSurface {
  fs: RunkoFS;
  readState?: {
    get(path: string): number | undefined;
    set(path: string, version: number): void;
  };
  /** 仅在触发上下文压缩时读取活跃及近期可续聊子代理清单。 */
  listActiveSubagents?: () => Promise<readonly RehydratedSubagent[]> | readonly RehydratedSubagent[];
}
