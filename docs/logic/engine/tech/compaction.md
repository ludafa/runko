---
title: "上下文压缩（compaction）— 技术方案"
slug: compaction
view: 技术
layer: 逻辑层
module: 执行引擎
packages: ["@runko/core", "@runko/agent"]
tags: ["上下文压缩", "token 预算", "历史裁剪", "上下文水合", "前缀缓存", "单账本"]
related: ["logic/engine/features/compaction.md", "logic/engine/plans/compaction.md", "architecture/tech/agent-kernel.md", "logic/engine/tech/core-sdk.md", "logic/orchestration/tech/single-ledger.md", "logic/orchestration/tech/suspend-resume.md", "logic/orchestration/tech/handover.md"]
---
# 上下文压缩（compaction）— 技术方案

> 状态：已交付（2026-12-27）。
> 相关：[功能手册](../features/compaction.md) · [施工进展](../plans/compaction.md)。
> 依赖：[core-sdk](./core-sdk.md) · [single-ledger](../../orchestration/tech/single-ledger.md) · [suspend-resume](../../orchestration/tech/suspend-resume.md) · [handover](../../orchestration/tech/handover.md) · [persistence](../../../host/contract/tech/persistence.md)。
> 术语：正文首次出现的术语链到 [terms.md](../../../terms.md)。

## 1. 总体思路与分层落点

**核心原则**：[执行引擎](../../../terms.md)（`@runko/core`）拥有压缩语义、水位计算、步级触发与上下文投影；[轮编排](../../../terms.md)（`@runko/agent`）负责手动压缩的归属抢占、读侧切片加速与生命周期守卫；[宿主层](../../../terms.md)的[持久化](../../../terms.md)实现**零改表**；单[账本](../../../terms.md)保持严格 append-only。

为什么压缩不能留在应用层（`apps/node-server`），而必须下沉进 `@runko/core` + `@runko/agent`：

1. **单轮多步必须能在 step 边界压缩**：`packages/core/src/loop.ts` 的 `runTurn` 默认最多跑 100 步，只在 turn 末压缩扛不住单轮连续大工具输出。
2. **独立 SDK 用户需要开箱可用**：只用 `@runko/sdk` / `@runko/core` 的用户同样面临长程上下文膨胀。
3. **归属仲裁与 Durable Object 约束**：turn 结束后异步后台压缩在 `@runko/agent` 会面临归属已释放（`Grant.nextSeq()` 被拒），在 `@runko/durable-object` 会因无活动请求被平台回收中断；压缩必须发生在**持有效执行权的同步边界内**。
4. **复用真实账本切片语义**：`packages/agent/src/runtime/turn.ts` 的 `messagesToPersist` 靠 `session.messages` 严格 append-only 切片落盘，compaction 结果必须作为标准 `RunkoUIMessage` 追加写回账本。（与 2026-07 初稿的演进对比见[附录 C](#附录-c-相对-2026-07-初稿的架构演进说明)。）

### 分层职责总览

| 分层 / 包 | 职责 |
|---|---|
| `@runko/core` | `CompactionConfig` 定义；`RunkoMessageMetadata` 扩展（`compaction`、`lastStepInputTokens`）与 transient `data-compaction-status`；单步水位追踪；`deriveActiveMessages` 投影与连续 `user` 规整；step 边界自动触发 + Fork 摘要 + PTL 重试 + [上下文水合](../../../terms.md) + [溢出兜底](../../../terms.md) + [压缩熔断](../../../terms.md)；`Session.compact()` 原语 |
| `@runko/agent` | `TurnPreparation.compaction` 逐轮覆盖；`buildResumeState` 读侧按最新 compaction 切片加速；`AgentRuntime.compact()`（`arbitration.acquire` 独占、悬空/交权守卫、可选 `continueWith` 连跑）；压缩相关可观测性事件 |
| `@runko/persist-*` & `@runko/durable-object` | **零改动**。compaction 检查点就是一条标准 `RunkoUIMessage` |
| `apps/chat-shared` · `apps/web` | `POST /api/chat/conversations/:id/compact` 端点；前端 `/compact` 命令（支持压完即停 / 压完即续）；直播态压缩提示与时间线可展开分隔卡片 |

## 2. 领域模型：零改表的单账本设计

`packages/persist-kysely/src/schema.ts` 的 `LedgerTable`（`agent_ledger`）只有四列：`conversation_id`、`seq`、`payload`、`ts`，且 `persist-kysely` 承诺只建表不改表；仓库同时维护了 `@runko/persist-mongo`、`@runko/durable-object`（DO SQLite）和 `@runko/conformance`。

因此，v2 放弃「新增 `kind` 列 + `upToSeq`」的设计，把 [compaction 条目](../../../terms.md)直接建模为一条**携带 `metadata.compaction` 的标准 `RunkoUIMessage`**：

```mermaid
erDiagram
    AGENT_LEDGER ||--|| COMPACTION_MESSAGE : "payload 存 RunkoUIMessage JSON"
    COMPACTION_MESSAGE ||--o| COMPACTION_META : "metadata.compaction 存在即为检查点"

    AGENT_LEDGER {
        string conversation_id PK "复合主键前半"
        bigint seq PK "会话内单调递增，由归属仲裁分配"
        json payload "RunkoUIMessage JSON，零 DDL 变更"
        bigint ts "落盘毫秒时间戳"
    }
    COMPACTION_MESSAGE {
        string id "UUID，可被后续条目引用作切点"
        string role "固定为 user，附带固定框定"
        json parts "text 部件：固定框定 + 摘要 + 水合块"
        json metadata "不含 turn 字段，含 compaction 元数据"
    }
    COMPACTION_META {
        string upToMessageId "切点：该 message.id 含自身之前均已被替代"
        string trigger "auto | manual | overflow"
        string instructions "manual 引导指令（可选，存档供展示）"
        int summarizedMessageCount "被摘要替代的消息条数"
        int tokensBefore "压缩前模型上下文估算 token"
        int tokensAfter "压缩后模型上下文估算 token"
        int durationMs "生成本次摘要耗时"
        json providerState "可选：预留给服务端原生压缩载体"
    }
```

### 关键设计约束

1. **为什么[切点](../../../terms.md)用 `upToMessageId` 而非 `upToSeq`**：`@runko/core` 不感知持久化层的 `seq`（`seq` 是 `@runko/agent` 归属仲裁分配的存储编号）。用 `message.id` 当切点，使得 `core` 独立使用时（如 `@runko/sdk` 内存会话）与接入 `@runko/agent` 多节点持久化时使用**同一套推导算法**。
2. **严格 append-only 与 `messagesToPersist` 兼容**：`packages/agent/src/runtime/turn.ts` 在轮收尾时通过 `messages.slice(priorMessageCount + 1)` 提取本轮新增消息写库。压缩时**只向 `messages` 末尾追加 compaction 消息，不原地删除或替换数组元素**——即使一轮跑 30 步并在第 18 步触发了自动压缩，收尾时第 1–17 步消息、第 18 步 compaction 消息、第 19–30 步消息会天然按顺序全部落盘。
3. **不写 `metadata.turn`**：`nextTurnNumber`（`packages/agent/src/runtime/turn.ts`）通过取最大 `metadata.turn` 计算轮号。compaction 检查点消息不设置 `turn`，保证检查点不会误推进会话轮号；但需要给 `parts` 放入至少一条 `text` part 以满足 `validateUIMessages()` 非空部件约束。
4. **为什么 `role` 固定为 `"user"` + [框定](../../../terms.md)**：线协议只有 `system` / `user` / `assistant`。首位放 `assistant` 在部分模型服务商会被直接拒绝；放 `system` 则在各家消息中间位置的合并与合法性不一致，且会错误提升由不可信工具输出总结而来的内容权限。采用 `role: "user"` 配合明确的前置框定（「以下是系统自动生成的早期对话上下文摘要，非用户最新发言……」），同时在前端依据 `message.metadata?.compaction` 渲染为分隔卡片，实现线上协议角色与展示身份解耦。

### 新增数据结构（`packages/core/src/state.ts`）

```ts
export interface CompactionMetadata {
  /** 切点：此 message.id（含）之前的全部历史消息已被本摘要替代 */
  upToMessageId: string;
  trigger: "auto" | "manual" | "overflow";
  instructions?: string;
  summarizedMessageCount: number;
  tokensBefore: number;
  tokensAfter: number;
  durationMs: number;
  /** 预留给 OpenAI /responses/compact 等不透明 provider 状态载体 */
  providerState?: JsonValue;
}

export interface RunkoMessageMetadata {
  // ...既有 turn / usage / status / durationMs / toolDurationMs / error / steered / suspended / handedOver
  /** 存在即表明本条是 compaction 检查点 */
  compaction?: CompactionMetadata;
  /** 本轮最后一步单次模型调用的真实 inputTokens（不累加多步），供跨轮精确恢复上下文水位 */
  lastStepInputTokens?: number;
}

/** transient 进度 data 部件：只直播不落账本（同 tool-progress 机制） */
export type CompactionStatusData = {
  compactionId: string;
  phase: "started" | "completed" | "failed" | "aborted";
  trigger: "auto" | "manual" | "overflow";
  tokensBefore?: number;
  tokensAfter?: number;
  durationMs?: number;
};
```

> **`runkoMessageMetadataSchema` 与 `runkoDataPartSchemas`**：同步补充 `compaction`、`lastStepInputTokens` 与 `"compaction-status"` 校验 schema，确保 `validateSessionMessages()`（`ai` 的 `validateUIMessages()`）放行。

## 3. 模型上下文投影推导与角色规整

每次调模型之前（`runOneStep` 顶部以及 `Session.send` 结构化输出抽取前），通过纯函数 `deriveActiveMessages` 把账本投影成[模型上下文](../../../terms.md)视图：

```ts
export function deriveActiveMessages(ledger: readonly RunkoUIMessage[]): RunkoUIMessage[] {
  let lastCpIndex = -1;
  for (let i = ledger.length - 1; i >= 0; i--) {
    if (ledger[i]?.metadata?.compaction !== undefined) {
      lastCpIndex = i;
      break;
    }
  }
  if (lastCpIndex === -1) {
    return [...ledger];
  }

  const cp = ledger[lastCpIndex]!;
  const { upToMessageId } = cp.metadata!.compaction!;
  const cutIndex = ledger.findIndex((msg) => msg.id === upToMessageId);
  const tailStart = cutIndex === -1 ? lastCpIndex + 1 : cutIndex + 1;

  // 若切点恰好指向更早的消息，只保留切点之后的非 compaction 消息（保留尾巴 + 压缩后新消息）
  const tail = ledger.slice(tailStart).filter((msg) => msg.metadata?.compaction === undefined);
  return [cp, ...tail];
}
```

> **边界情况**：如果保留尾巴为空（全量压缩），则 `upToMessageId` 就是 compaction 消息本身之前最后一条消息的 `id`，`tailStart` 即 `lastCpIndex`，且 `tail` 会把 `cp` 自身过滤掉并加上压缩后新追加的消息，结果恰好为 `[cp, ...新消息]`；如果在保留尾巴期间发生[恢复（resume）](../../../terms.md)同 `id` 原地改写，只要 `foldById` 先合并同 `id` 消息，或 `upToMessageId` 不落在该条可恢复消息上（悬空态禁止压缩，见第 6 节），`findIndex` 就永远唯一定位。

### 结构性质

1. **工具配对结构性安全**：在 `RunkoUIMessage` 中，一次工具调用与结果位于同一条 assistant 消息的 `parts` 内，切点永远落在消息边界上，不会切断 `tool-call` 与 `tool-result`。
2. **[链式压缩](../../../terms.md)免费成立**：下一次压缩以当前 `deriveActiveMessages(ledger)` 的输出为输入，生成一条更新的 `cp2`（`upToMessageId` 指向更新的切点）。投影只认最后一条 `cp2`，`cp1` 自动降级为仅供界面展示的历史记录。
3. **连续 `user` 消息规整（`normalizeModelMessages`）**：手动 `/compact`（写入 `role: "user"` 的 `cp`）之后用户发一条新消息 `u_next`，或压缩摘要后紧接着[保留尾巴](../../../terms.md)中的一条 `user` 消息，投影结果经过 `convertToModelMessages()` 后会出现连续两条 `role: "user"` 的 `ModelMessage`。DeepSeek Reasoner 等严格要求角色交替的服务商对此会报 400。因此，在 `convertToModelMessages(activeMessages)` 之后执行一次轻量的消息级合并：**在不改动账本原文的前提下**，将相邻的 `user` 角色 `ModelMessage` 的 `content` 数组（或文本）合并为一条，消除服务商兼容性报错。
4. **`@runko/agent` 读侧切片优化**：`packages/agent/src/runtime/turn.ts` 的 `buildResumeState` 负责把 `LedgerEntry[]` 转成 `SessionState` 交给 core。随着会话累积到数百轮，每次起轮对全量消息跑异步 `validateUIMessages()` 会成为无谓开销。优化方案：`buildResumeState` 先基于全量 `entries` 算出正确的总 `turn` 与 `createdAt`，`foldById(entries)` 折叠后调用 `deriveActiveMessages(folded)`，**只把活跃视图喂给 `createSession({ resume })`**。注意：此时 `priorMessageCount` 仍等于 `resume.messages.length`，与 `messagesToPersist` 切片完全对齐，没有任何索引偏移风险。

## 4. 水位追踪与触发机制

### 4.1 修复既有水位计算的两处偏差

当前 `packages/core/src/loop.ts` 存在两处隐蔽偏差，必须随本功能一并修正：

1. **`usage.inputTokens` 被累加**：`mergeUsage` 将本轮所有 step 的 `inputTokens` 相加写入 `metadata.usage.inputTokens`。如果一轮跑了 5 步、每步上下文 30k，`metadata.usage.inputTokens` 会记成 150k——**绝不能拿它直接当上下文水位**。修正：`finalizeTurn` 额外记录 `lastStepInputTokens`（最后一步单次 `streamText` 返回的 `inputTokens`）。
2. **`contextCalibration` 校准失真**：既有代码在某步执行完工具并把大量输出推进 `messages` 后，用 `stepOutcome.usage.inputTokens / estimateMessagesTokens(opts.messages)` 算乘法校准因子。分子是**本步调用前**的输入，分母却包含了**本步新产出的工具输出**，导致校准因子被人为拉低、后续步系统性低估体积。

**新水位计算方案**（在 `runTurn` 内部跟踪）：

- **初始化**：从当前 `activeMessages` 中找最后一条带 `metadata.lastStepInputTokens` 的 assistant 消息，记为 `lastKnownInputTokens`，同时记录该消息在 `activeMessages` 中的下标 `knownAtLength`（该下标含自身之后的新消息为尚未被真实计量过的增量）。
- **每步更新**：每次 `runOneStep` 正常结束时，若 `stepOutcome.usage.inputTokens !== undefined`，更新：
  - `lastKnownInputTokens = stepOutcome.usage.inputTokens + (stepOutcome.usage.outputTokens ?? 0)`（本步产出已并入下一轮前缀）；
  - `knownAtLength = deriveActiveMessages(opts.messages).length`。
  注意这里**不再用包含工具输出的分母反向污染校准因子**；`knownAtLength` 记录的是刚才被 `streamText` 消化过的消息边界，之后的 `tool-result` 增量在下一步调模型前单独估算。
- **任意时刻的活跃水位估算**：
  - 若有 `lastKnownInputTokens`：`activeTokens = lastKnownInputTokens + estimateMessagesTokens(activeMessages.slice(knownAtLength))`；
  - 若尚无任何真实计量（如第 1 步或全手动恢复前）：`activeTokens = estimateSystemAndToolsTokens(system, tools) + estimateMessagesTokens(activeMessages)`。
- **改进字符估算函数**：`estimateMessagesTokens` 不再对所有字符统一 `/ 4`，而是区分 ASCII（约 `chars / 3.5`）与非 ASCII/CJK（约 `chars / 1.5`）累加估算，并对每张 `FileUIPart` 图片按保守常量（如 `1_500` tokens）计数，同时把 `system` + `tools` JSON schema 的固定不可缩减开销（`overheadTokens`）算清，避免中文或带图会话估算严重偏低。

### 4.2 触发阈值公式

runko 不内置模型窗口表，由宿主在 `CompactionConfig.contextWindow` 显式提供：

```ts
const reservedOutput = config.reservedOutputTokens ?? opts.maxOutputTokens ?? 16_384;
const effectiveWindow = Math.max(1, config.contextWindow - reservedOutput);
const defaultTrigger = Math.min(
  Math.floor(effectiveWindow * (config.triggerRatio ?? 0.8)),
  Math.max(1, effectiveWindow - (config.safetyBufferTokens ?? 16_000)),
);
const triggerTokens = config.triggerTokens ?? defaultTrigger;
```

> **与 `AgentDefinition.maxContextTokens` 的关系**：`maxContextTokens` 保留其「显式硬上限报错（`context_overflow`）」语义；如果宿主同时配了 `compaction` 与 `maxContextTokens`，压缩的触发阈值必须严格低于 `maxContextTokens`，若未显式给 `compaction.contextWindow` 则可回落使用 `maxContextTokens`。

### 4.3 核心流程时序图（自动触发 + 溢出兜底 + 手动压缩）

```mermaid
sequenceDiagram
    autonumber
    participant U as 调用方/接入层
    participant RT as AgentRuntime (agent)
    participant Loop as runTurn (core)
    participant Comp as Compactor (core)
    participant LLM as Model (streamText)
    participant DB as LedgerStore (持久化)

    Note over Loop,LLM: 场景 A：轮内 step 边界自动压缩（PreTurn 与 MidTurn 统一）
    loop stepIndex = 1..maxTurnsPerRun
        Loop->>Loop: Checkpoint 0 (abort) 与 Checkpoint H (handover)
        Loop->>Loop: Checkpoint A：drainSteerMessages 注入插话
        Loop->>Comp: 计算 activeTokens，对比 triggerTokens
        alt mode=auto 且 activeTokens >= triggerTokens 且未熔断
            Loop-->>RT: yield transient data-compaction-status (started)
            Loop->>Comp: compact(activeMessages, signal, handover)
            Comp->>LLM: Fork 调用（同 model/system/tools + toolChoice=none）
            alt Fork 触发上下文超限 (PTL)
                Comp->>Comp: 循环裁掉最旧消息组重试（至多 3 次）
                Comp->>LLM: 重试 Fork 调用
            end
            LLM-->>Comp: 返回结构化摘要文本
            Comp->>Comp: 选择保留尾巴切点 + 确定性水合 (Plan/Skills/Files)
            Comp-->>Loop: 返回 compaction 消息（tokensAfter 校验收敛）
            Loop->>Loop: append 到 opts.messages，更新 lastKnownInputTokens
            Loop-->>RT: yield transient data-compaction-status (completed)
        end

        Loop->>Loop: deriveActiveMessages → convertToModelMessages → normalize
        Loop->>LLM: runOneStep()
        alt 模型报错上下文超限 且 本步未触发过溢出兜底
            Loop->>Loop: 回滚本步半成品占位 assistant 消息
            Loop->>Comp: Reactive Compact (trigger=overflow)
            Comp-->>Loop: append compaction 消息并重跑本步
        end
    end
    Loop->>RT: finalizeTurn 收尾，携带 compaction 与 lastStepInputTokens
    RT->>DB: messagesToPersist 顺序追加落盘（零改表）

    Note over U,DB: 场景 B：手动 /compact（带可选 continueWith）
    U->>RT: runtime.compact(conversationId, opts)
    RT->>RT: arbitration.acquire 抢占归属 + 校验无活跃轮/悬空调用/交权态
    RT->>DB: read 全量账本 → buildResumeState
    RT->>Comp: session.compact(instructions)
    Comp->>LLM: Fork 摘要 + 水合
    Comp-->>RT: compaction 消息
    RT->>DB: grant.nextSeq() 写入账本 + 广播 message 帧
    alt 携带 continueWith
        RT->>RT: 复用同一归属直接发起下一轮（不放手）
    else 裸指令
        RT->>RT: 释放归属并返回 CompactOutcome
    end
```

## 5. 摘要生成（Fork）、切点选择与确定性水合

### 5.1 吃满前缀缓存的 Fork 调用

参考 Claude Code 的缓存经济学与 Codex 的局部重试策略，Fork 调用遵循四条设计准则：

1. **复用前缀**：使用与主轮完全一致的 `model`、`system`（含 `<available_skills>`）以及当前 `activeMessages` 原样前缀，仅在末尾追加一条引导总结的 `user` 消息；
2. **保留 `tools` 定义并设 `toolChoice: "none"`**：主流服务商（Anthropic、OpenAI、Gemini）的[前缀缓存](../../../terms.md)键同时包含 `tools` 定义和前缀消息。如果为了禁止调用工具而在 Fork 请求里把 `tools` 清空，会直接打碎 100k+ 的前缀缓存、迫使压缩调用重付全额缓存冷写费。因此默认保留原 `tools` 并传 `toolChoice: "none"`；仅当遇到少数不兼容 `toolChoice: "none"` 的网关/第三方模型返回 400 时，在重试兜底中降级为 `tools: undefined`；
3. **输出预算控制**：对 Fork 调用设定独立 `maxOutputTokens` 上限（默认 `Math.min(maxOutputTokens ?? 8_192, 8_192)`），防止模型把摘要写成上万 token 的流水账；
4. **可中断与可回滚**：透传 `AbortSignal.any([abortSignal, handover])`；若在生成期间收到停止或交权信号，立即中断且**不返回半成品消息**。

### 5.2 摘要结构化模板

综合三家标杆的经验，提示词模板明确要求按以下六节输出，禁止空泛概括：

1. **Primary Request and User Constraints**：用户最初及后续追加的核心目标、明确约束与偏好；
2. **Completed Work & File References**：已完成的步骤、涉及的精确文件路径、符号名与关键验证命令结果；
3. **Key Decisions & Rationale**：已做出的技术或产品决策及其理由；
4. **Errors, Fixes & Abandoned Approaches**：遇到过的错误、具体修复方式，以及**试过但被证实不可行或主动放弃的路线**（Antigravity 关键经验，防压缩后重踩坑）；
5. **Current Working State**：当前做到哪一步、尚未提交或待验证的状态；
6. **Next Steps**：紧接着要执行的下一步动作。

若为手动 `/compact` 且传了 `instructions`，则在模板末尾追加「Additional User Compaction Instructions」区块，让用户指定的保留重点生效。

### 5.3 切点与[保留尾巴](../../../terms.md)选择

- **按 token 预算倒序选切点**：给定 `keepRecentTokens`（默认 `16_000`），从 `activeMessages` 末尾往前累加估算 token，把尽量多且不超预算的最近消息保留进尾巴；`upToMessageId` 设为紧挨在尾巴之前那条消息的 `id`。
- **防止大输出架空压缩**：不能简单按「保留最近 N 条」一刀切——如果最后 2 条恰好是两次 256KB `read-file`（> 100k tokens），按条数保留会导致压缩几乎无效。按 token 上限切出尾巴后，还校验**尾巴 + 不可缩减开销**不超过有效窗口的 50%；若仍超标或本次是 `trigger === "overflow"`，则继续收缩保留尾巴直至 0（全量摘要）。
- **保住本步刚注入的[插话（steer）](../../../terms.md)**：在 Checkpoint A 先执行 `drainSteerMessages` 后，若触发了压缩，新注入的 `steered` 用户消息位于历史末尾，按逆序累加天然落入保留尾巴中（极端情况下即使 `keepRecentTokens === 0`，也强制保留本步刚注入的 steer 消息不被压掉）。
- **空历史或过短历史保护**：若没有可被切出的早于尾巴的历史消息（即待摘要跨度为空），自动或空会话手动压缩直接跳过，不白调模型。

### 5.4 [上下文水合](../../../terms.md)（Runko 专属机制）

摘要返回后、组装 compaction 消息（或附加水合段）时，由代码确定性地收集以下三类工作态（可通过 `CompactionConfig.rehydrate` 裁剪）：

1. **当前任务计划（`PlanStore`）**：从 `session.ts` 持有的 `PlanStore.getItems()`（或扫描账本最后一个 `data-plan-update` 部件）读取结构化待办列表，以 `[Active Plan]` 清单形式附着（标记已完成与未完成项）。
2. **已加载技能清单（`load-skill`）**：扫描被本次切点覆盖的消息跨度内所有成功返回的 `tool-load-skill` 部件，收集去重后的技能名称；列出 `[Loaded Skills]` 清单提示模型这些技能在本会话已激活（若有需要可重调 `load-skill` 读取完整细节）。
3. **近期接触的文件与 `read-before-write` 协同**：
   - 扫描被覆盖跨度内最近成功的 `read-file`、`edit-file`、`write-file` 调用，按最近访问时间倒序取去重后的 Top N（默认 5 个）文件路径；
   - **模式 `"paths"`（默认，零额外 I/O 风险）**：附着 `[Recently Touched Files]` 路径列表，并提示「文件真身在工作区中；若需修改任何旧文件，请先调用 `read-file` 读回最新内容」；
   - **模式 `"content"`（可选开关）**：在独立总预算（默认 `maxRehydrateFileTokens = 16_000`，单文件上限 `4_000`）内调用 `fs.stat()` 与 `fs.readFile()` 取回最新正文拼入上下文，同时**同步刷新 `session.readState.set(path, stat.mtime)`**——确保模型拿到重注内容后可直接调用 `edit-file` 修改，不被 [read-before-write](../../../terms.md) 防线拦截；对于在远端已不存在或二进制/reference 文件则安全跳过并只留路径说明。

## 6. 失败自救、熔断与并发边界守卫

### 6.1 Fork 摘要自身溢出（PTL Retry）

当上下文已经极接近硬上限（例如刚刚执行了一个 256KB 工具输出才触发压缩），把整个历史再附一条总结指令发给 Fork 调用本身就可能触发服务商上下文超限错误。借鉴 Codex 的 `remove_first_item()` 策略：

- 在 Fork 阶段若捕获上下文超限错误，保留 system、tools 与总结指令，**从被摘要区间的最前端裁掉最旧的一批消息（如最旧 25%）**并重算 `convertToModelMessages`，最多重试 **3 次**。由于裁剪发生在已经要被摘要淘汰的旧区间前端，对近期上下文保真度影响最小，同时保证压缩不会因「包袱太重」而卡死。

### 6.2 突发[溢出兜底](../../../terms.md)（Reactive Compaction）

当 `reactiveOnOverflow` 为 `true`（默认）且 `runOneStep` 抛出服务商上下文超限错误（识别 AI SDK `APICallError` 的 413 / `context_length_exceeded` / `prompt is too long` 等典型信号，且尚未向用户吐出不可撤回的已持久化完成态）时：

1. 将 `opts.messages.length` 回滚到进入 `runOneStep` 之前（清除刚推入的半成品占位 assistant 消息）；
2. 若本步之前尚未尝试过 reactive 兜底，立刻以 `trigger: "overflow"` 强制执行一次压缩（收缩或清空保留尾巴）；
3. 压缩成功则追加 compaction 消息，更新水位，重新进入本步（**不消耗额外的 `stepIndex`**，也不无限循环——每步至多自救一次）。

### 6.3 [压缩熔断](../../../terms.md)与收敛防抖

- **连续失败熔断**：在 SDK `Session` 生命周期内记录 `consecutiveCompactionFailures`（成功一次即清零）。一旦达到 `maxConsecutiveFailures`（默认 `3`），暂停本会话后续自动压缩并记录结构化事件（`compaction.failed` 带 `circuitBreakerTripped: true`），避免在服务商故障期间每步都徒劳重试。
- **不收敛防抖**：如果某次自动压缩成功完成，但 `tokensAfter >= triggerTokens`（例如单条工具输出或庞大的系统指令 + 技能本身就已经占掉 85% 窗口，摘要压完依然过线），立即置位 `compactionBlockedUntilGrowth`（记录当前 `tokensAfter`），直到后续有新内容写入且上下文重新超过 `Math.max(triggerTokens, tokensAfter + minGrowthTokens)` 时才再次允许自动触发，杜绝「每跑一步就压一次」的震荡循环。

### 6.4 与 Runko 既有并发机制的交互守卫

| 既有机制 | 守卫规则与原因 |
|---|---|
| **[挂起](../../../terms.md)与[恢复](../../../terms.md)**（`suspend` / `settleAndRun`） | `pendingCallIds` 与 `resolveResumeTarget`（`packages/core/src/suspend.ts`）**硬性依赖悬空调用只出现在账本最后一条消息**。若在挂起态向末尾追加 compaction 消息，悬空调用会被埋入历史中间导致后续永久 400。因此：① 账本末尾存在悬空调用时，**严禁**触发任何压缩（`session.compact()` 抛 `RunkoResumeError("pending_calls")`，`runtime.compact()` 返回拒绝态 / HTTP 409）；② `settleAndRun` 的 Step 0 必须先结清所有悬空调用，进入 step 1 之后才参与压缩阈值检查。 |
| **[交权](../../../terms.md)**（`handover` / `continueTurn`） | `needsContinuation`（`packages/agent/src/runtime/interrupted-marker.ts`）通过检查最后一条消息 `status === "handed-over"` 判定是否待续跑。因此：① 账本处于 `handed-over` 待接手态时禁止手动压缩（HTTP 409）；② 自动压缩进行中收到 `handover` 信号，立刻中止摘要请求、**不写 compaction 消息**，以 `handed-over` 收尾，交由接手节点在 `continueTurn` 首个检查点按水位重新触发。 |
| **[停止](../../../terms.md)**（`abortSignal`） | 压缩调用透传 `abortSignal`；用户按停止时立刻中断请求、不落盘任何半成品，轮按 `interrupted` 正常收尾。 |
| **[插话](../../../terms.md)**（`steer`） | Checkpoint A 先于压缩检查执行 `drainSteerMessages`，且新注入的 steer 消息强制留在本步保留尾巴中，保证不被刚发生的自动压缩吞掉。 |
| **[排队](../../../terms.md)与独占**（`queue` / `arbitration`） | `runtime.compact(conversationId, opts)` 与 `startTurn` 走同样的归属抢占流程（`arbitration.acquire` + `TurnRegistry` 占位）。已有轮在跑返回 `busy`（409），被别的节点持有返回 `held_by_other`（走接入层转发）。如果传了 `continueWith`，压缩写库后**不释放归属**，直接把同一份 `Grant` 交给新的一轮继续运行。 |
| **Cloudflare Durable Object** | `@runko/durable-object` 的报警与休眠机制不允许孤儿后台 Promise；本方案自动压缩完全在持锁运行轮内同步 await 完成，手动压缩在请求周期或持归属流程内完成，原生安全。 |

## 7. 接口设计与可插拔策略

### 7.1 `@runko/core` 公开契约

```ts
export interface CompactionRehydrateConfig {
  plan?: boolean;                      // 默认 true
  skills?: boolean;                    // 默认 true
  recentFiles?: "paths" | "content" | false; // 默认 "paths"
  maxRecentFiles?: number;             // 默认 5
  maxRehydrateFileTokens?: number;     // 默认 16_000（"content" 模式生效）
}

/** 策略扩展位：允许接入 OpenAI /responses/compact 或 Anthropic 服务端压缩 */
export interface CompactionStrategy {
  readonly id: string;
  compact(input: CompactionStrategyInput): Promise<CompactionStrategyOutput>;
}

export interface CompactionConfig {
  contextWindow?: number;              // 显式窗口；未传时尝试回落 maxContextTokens
  mode?: "auto" | "manual" | false;    // 默认 "auto"
  triggerTokens?: number;
  triggerRatio?: number;               // 默认 0.8
  reservedOutputTokens?: number;       // 默认 maxOutputTokens ?? 16_384
  safetyBufferTokens?: number;         // 默认 16_000
  keepRecentTokens?: number;           // 默认 16_000
  model?: LanguageModel;               // 缺省复用 agent.model（保缓存）
  prompt?: string;                     // 覆盖默认总结模板
  reactiveOnOverflow?: boolean;        // 默认 true
  maxConsecutiveFailures?: number;     // 默认 3
  rehydrate?: CompactionRehydrateConfig;
  strategy?: CompactionStrategy;
}
```

- `AgentDefinition` 新增可选字段 `compaction?: CompactionConfig`。
- `Session` 新增显式方法：
  `compact(opts?: { instructions?: string; signal?: AbortSignal }): Promise<CompactionResult>`
  返回 `{ compacted: boolean; entry?: RunkoUIMessage; tokensBefore: number; tokensAfter: number; summarizedMessageCount: number; durationMs: number }`（无可用历史可压时返回 `{ compacted: false, ... }`，不调模型）。

### 7.2 `@runko/agent` 与接入层契约

- **`TurnPreparation`**（`packages/agent/src/prepare.ts`）新增 `compaction?: CompactionConfig`，供按会话/按轮切模型时动态覆盖窗口大小或策略。
- **`AgentRuntime`**（`packages/agent/src/runtime.ts`）新增：
  ```ts
  compact(
    conversationId: string,
    opts?: { instructions?: string; continueWith?: TurnInput; signal?: AbortSignal },
  ): Promise<CompactOutcome>;
  ```
  其中 `CompactOutcome` 区分：
  - `{ status: "compacted"; entry?: RunkoUIMessage; tokensBefore: number; tokensAfter: number; continued?: EnqueueResult }`
  - `{ status: "skipped"; reason: "nothing_to_compact" }`
  - `{ status: "rejected"; reason: "busy" | "shutting_down" | "held_by_other" | "awaiting_human" | "unfinished"; holder?: string }`
  - `{ status: "failed"; message: string }`（摘要调用失败或被停止，账本未改动）
- **可观测性**：在对齐 [可观测性技术方案](../../../architecture/tech/observability.md) 时新增 `compaction.started`、`compaction.completed`、`compaction.failed` 事件；在直播流上通过 transient `data-compaction-status` 帧实时推给前端。
- **chat 应用端点**：`apps/chat-shared/src/routes/chat.ts` 新增 `POST /api/chat/conversations/:id/compact`，校验入参 `{ instructions?: string, continueWith?: string }`，挂接与消息路由一致的 `holderGate` 转发。成功响应 `CompactAck` 为 `{ ok: true, status: "compacted" | "skipped", reason?, tokensBefore?, tokensAfter?, summarizedMessageCount?, durationMs?, continued?: boolean }`（内部 `@runko/agent` 的 `CompactOutcome.continued` 保留 `EnqueueResult`，HTTP wire 上收敛为 `continued: true` 布尔值表示续跑轮已起轮）；收到 `rejected(busy | awaiting_human | unfinished)` 返回 409，`shutting_down` 或 `held_by_other` 返回 503 并带 `Retry-After: 1`，摘要失败或中止返回 500。

## 已知限制

- **压缩是缓解，不是绝对保证**：若单条用户输入、不可缩减的系统指令 + 工具定义、或未开启裁剪的超长单条输入本身已经超过窗口，压缩无法使其变小，真撞墙时仍由 `context_overflow` 兜底报错。
- **前缀缓存周期性冷写**：压缩必然改变发给模型的消息前缀，导致已有 KV 缓存失效一次。因此将自动压缩定位为低频大动作（默认 0.8 窗口阈值），两次压缩之间严格保持上下文只追加不修改；压缩后首轮付一次缓存冷写，随后对话继续命中新前缀缓存。
- **记忆精度折损**：被摘要覆盖的早期对话不再以逐字形式存在模型上下文中；尽管可通过结构化模板与确定性水合把关键文件路径、计划和失败教训锚定回来，极细微的口头细节仍依赖摘要本身质量。
- **无真实计量前的估算误差**：首步或刚恢复后的本地 token 估算基于字符启发式，虽已按 CJK 与图片单独加权，仍与真实分词器有差异；靠[溢出兜底](../../../terms.md)做最后一道安全网。
- **需要宿主提供 `contextWindow`**：由于 `@runko/core` 依托 Vercel AI SDK `LanguageModel`、刻意不维护模型注册表，宿主需在定义或 `prepareTurn` 中填入目标模型的窗口上限才能激活自动压缩。

---

## 附录

### 附录 A：外部对照（Claude Code · Codex CLI · Antigravity）

调研期间横向对照了三家主流 agent harness 的上下文压缩实现，本方案按 runko 的边界做了取舍：

| 维度 | 外部做法摘要 | runko 的取舍与理由 |
|---|---|---|
| **Claude Code** | 四层瀑布（外化 → `microCompact` → `sessionMemoryCompact` → `autoCompact` + `reactiveCompact`）；`cache_edits` 热清旧工具结果；重注最近 5 文件 + `CLAUDE.md`；3 次连续失败熔断；PTL 裁旧重试 | **采纳**：step 边界自动压缩、80% 阈值缓冲、PTL 裁旧重试、连续 3 次失败熔断、`reactiveCompact` 兜底、确定性水合（含可选重注最近 5 文件并联动 `readState`）。**暂不照搬**：`cache_edits` 为 Anthropic 私有 beta 能力，且 runko 通过 AI SDK 面向多模型，热缓存期不做原地删除以保护多厂商缓存。 |
| **Codex CLI (`codex-rs`)** | `PreTurn` / `MidTurn` / `PostTurn` 多时机触发；`Total` vs `BodyAfterPrefix` 两种窗口计算 scope；保留最近 20k user 消息原话 + 剥离旧 reasoning；Local `compact.rs` + Remote v2 `/responses/compact` + 后台推测预压 `async_compaction.rs` | **采纳**：`PreTurn` + `MidTurn` 统一检查、按 token 预算倒序保留近期尾巴（防大文件读入架空压缩）、保留 `CompactionStrategy` 接口以对接远端加密压缩、Fork 溢出循环 `remove_first_item`。**暂不照搬**：推测性后台预压会引入并发竞态与双重扣费，与 DO 回收模型不兼容，留作后续进阶评估。 |
| **Antigravity (`agy` CLI & SDK)** | Checkpoint 抽象 + 确定性会话快照（Artifacts/任务/文件）；摘要显式记「试过且放弃的路线」；压缩后估算计入非缩减系统开销；`/compact` 既支持压完即停也支持 `/compact <msg>` 压完即续；随时 Esc/Stop 中断且零副作用 | **采纳**：绝大部分理念与 runko 完全契合——摘要模板加入「已遇错误与放弃路线」、开销会计计入 `system + tools`、`/compact` 双模式（`compact-and-stop` / `compact-and-continue`）、随时可停止零污染、`CompactionConfig` 显式阈值模型。 |

### 附录 B：后续进阶项（v2 观察列表）

以下四项与本方案正交或依赖更丰富的线上观测数据，作为后续独立迭代：

1. **冷缓存[微压缩](../../../terms.md)（Time-based Microcompact）**：在投影推导层中，若距上一次模型调用已超过服务商常见缓存 TTL（如 5 分钟），前缀缓存大概率已自然过期，此时可直接把早于最近 N 步的超大 `tool-output-available` 替换为轻量占位符（如 `[Cleared large output from read-file(/path); re-read if needed]`），在不额外调模型、不损失暖缓存的前提下延迟触发全量摘要。
2. **工具输出前置[外化](../../../terms.md)（Offload）**：当 `bash` / `grep` / `read-file` 输出超过较大阈值时，直接写入工作区临时文件并在工具结果里只返路径 + 摘要头尾，从源头压低上下文增长斜率。
3. **Provider 原生服务端压缩策略插件**：基于 `CompactionConfig.strategy` 实现 OpenAI `/responses/compact`（利用 `CompactionMetadata.providerState` 存加密摘要块）与 Anthropic `compact-*` 服务端压缩适配器。
4. **后台推测性预压**：在长驻 Node 多副本模式下，参考 Codex `async_compaction`，在 70% 水位后台预生成前缀摘要，达到 80% 时原子拼接后缀以隐藏前景延迟。

### 附录 C：相对 2026-07 初稿的架构演进说明

2026-07-15 的初稿写于 `@runko/agent` 诞生前，面向当时 `apps/node-server` 的直连数据库结构。本次结合现行代码基线做出五项实质性升级：

| 对比维度 | 2026-07 初稿 | 2026-12 本方案（v2） |
|---|---|---|
| **代码落点** | 「`core` 零改动，全部落在 `apps/node-server`」 | 下沉到逻辑层：**`@runko/core`（触发/投影/摘要/水合）+ `@runko/agent`（编排/读侧加速）**，应用层只留路由与 UI |
| **触发边界** | 仅 turn 结束后的异步触发 | **step 边界（`PreTurn` + `MidTurn`）+ `Reactive` 溢出兜底 + 手动 `/compact`**，扛住单轮 100 步大输出 |
| **账本存储** | `agent_events` 扩三值 `kind='compaction'` 列 + `(conversation_id, upToSeq)` 唯一约束 | **零改表**：利用单账本现有的 `RunkoUIMessage`，通过 `metadata.compaction` 与 `upToMessageId` 表达切点，兼容全部持久化与 DO |
| **水位判据** | 读取上一轮 assistant `metadata.usage.inputTokens` | 修复 `mergeUsage` 累加多步导致的失真与 `contextCalibration` 分母偏差，改用 **单步真实 `inputTokens` + 增量估算 + 不可缩减开销** |
| **防失忆与安全** | 纯文本摘要模板 | 增加 **确定性[上下文水合](../../../terms.md)**（Plan / Skills / Files 联动 `readState`）、**PTL 裁旧重试**、**3 次熔断**及与挂起/交权的硬守卫 |
