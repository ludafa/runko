---
title: "子代理（subagent）— 技术方案"
slug: subagent
view: 技术
layer: 逻辑层
module: 轮编排
packages: ["@runko/agent", "@runko/core", "@runko/virtual-fs", "@runko/persist-kysely", "@runko/persist-mongo", "@runko/durable-object"]
tags: ["子代理", "子会话", "SubagentLink", "同节点亲和", "挂起", "人在回路", "工作区隔离", "前缀缓存"]
related: ["logic/orchestration/features/subagent.md", "logic/orchestration/plans/subagent.md", "architecture/tech/agent-kernel.md", "logic/orchestration/tech/agent-runtime.md", "logic/orchestration/tech/suspend-resume.md", "logic/orchestration/tech/turn-abort.md", "logic/orchestration/tech/handover.md", "logic/orchestration/tech/single-ledger.md", "logic/engine/tech/compaction.md", "host/contract/tech/persistence.md"]
---
# 子代理（subagent）— 技术方案

> 状态：已实现。
> 相关：[功能手册](../features/subagent.md) · [施工进展](../plans/subagent.md)。
> 依赖/延续：[架构总纲 · 技术方案](../../../architecture/tech/agent-kernel.md) · [轮编排运行时](./agent-runtime.md) · [挂起与恢复](./suspend-resume.md) · [停止本轮](./turn-abort.md) · [交权](./handover.md) · [UIMessage 单账本](./single-ledger.md) · [上下文压缩](../../engine/tech/compaction.md) · [持久化契约](../../../host/contract/tech/persistence.md)。
> 术语：正文首次出现的项目术语链到 [terms.md](../../../terms.md)；本文不自建术语块。

## 1. 总体架构与分层边界

一句话：**轻档把[子代理](../../../terms.md)封装成 `@runko/core` 的隔离子 `Session` 同步工具；完整档把子代理建模为 `@runko/agent` 的一等公民[子会话](../../../terms.md)（`childConversationId`），通过薄表 `SubagentLink` 挂在父会话下，复用全部既有持久化、[归属仲裁](../../../terms.md)、[挂起](../../../terms.md)与[交权](../../../terms.md)机制。**

| 包 | 落点文件与核心符号 | 职责 |
|---|---|---|
| `@runko/core` | `subagent.ts`（`SubagentDefinition`、`defineSubagent`、`buildAvailableSubagentsBlock`、`createSyncSpawnAgentTool`） | 轻档纯声明、静态 `<available_subagents>` 生成、同步隔离子 `Session` 工具 |
| `@runko/core` | `agent.ts`（`AgentDefinition.subagents`、`subagentLimits`） | 在 agent 定义上挂载子代理声明与整树护栏 |
| `@runko/core` | `types.ts`（`Tool.concurrentSafe`、`Tool.managedTimeout`） | 让同一步多个安全工具并行结算、豁免普通工具默认 `2m` 超时 |
| `@runko/core` | `state.ts`（`RunkoDataParts`、`RunkoMessageMetadata`） | 新增 `subagent-progress`（transient）与 `subagent-ref`（持久）、`subagentUsage` |
| `@runko/core` | `loop.ts` | 按调用隔离 `DerivedDataCollector`、并发批认 `concurrentSafe`、`managedTimeout` 豁免 |
| `@runko/core` | `compaction/rehydrate.ts`（`RehydrateSurface.listActiveSubagents`） | 上下文压缩后确定性水合活跃子代理列表 |
| `@runko/core` | `load/load-agent.ts`、`load/load-agent-fs.ts` | L3 扫描 `.agents/agents/*.md`（见[附录 A](#附录-al3-agentsagentsmd-解析规范)） |
| `@runko/virtual-fs` | `overlay.ts` 及新增 `mergeOverlay(base, overlay)` | `OverlayFS` 零拷贝套娃、结构化 diff 与冲突检测写回 |
| `@runko/agent` | `persistence.ts`（`SubagentLink`、`SubagentLinkStore`、`Persistence.subagents?`） | 可选持久化契约，不破坏旧适配器 |
| `@runko/agent` | `prepare.ts`（`PrepareTurnContext.subagent?`） | 向宿主透传子会话角色、深度、隔离模式与同节点 `parentFs` |
| `@runko/agent` | `runtime/reasons.ts`（`SuspendReason`） | 新增 `"awaiting-subagent"` 与 `"awaiting-parent"` 两个宿主挂起理由 |
| `@runko/agent` | `runtime/subagent-tools.ts` | [子代理五件套](../../../terms.md)、固定 `tools` 列表、`list-agents` 防轮询、`stop-agent` 禁停自身 |
| `@runko/agent` | `runtime/subagent-bridge.ts` | [同节点亲和](../../../terms.md)派发器、内存窗口等待、子完结唤醒、HITL 三档桥接 |
| `@runko/agent` | `runtime/queue.ts`、`interrupted-marker.ts`、`runtime.ts` | `findAnsweredCall` 接入 `SubagentLink`、解耦 `awaiting-subagent` 与 `awaiting_human`、级联停止、`recover` 收口 |
| `@runko/persist-kysely` | `schema.ts`、`migrate.ts`、`subagents.ts` | 新增独立表 `agent_subagent_links`（遵守「只建表、不改表」迁移承诺） |
| `@runko/persist-mongo` | `collections.ts`、`migrate.ts`、`subagents.ts` | Mongo 集合与索引实现 `SubagentLinkStore` |
| `@runko/durable-object` | `runtime.ts` 与宿主 `SubagentDispatcher` | `SubagentLinkStore` 落共享 D1，跨 DO 走 stub RPC + `alarm()` 兜底 |
| 接入层（`apps/*`） | `routes/chat.ts`、`agent/turn-assembly.ts`、`conversation-grants.ts` | 公开列表端点（见[附录 B](#附录-b接入层公开端点草案chat-应用)）、子会话只读继承父授权 |

## 2. 业务数据领域设计

### 2.1 实体关系图

```mermaid
erDiagram
    CONVERSATION ||--o{ LEDGER_ENTRY : "追加"
    CONVERSATION ||--o{ DECISION : "留底"
    CONVERSATION ||--o{ QUEUED_INPUT : "排队"
    CONVERSATION ||--o| LEASE : "同时最多一个持有者"
    CONVERSATION ||--o{ TOOL_TAIL : "交权收尾"
    CONVERSATION ||--o{ SUBAGENT_LINK : "作为父会话派生"
    SUBAGENT_LINK ||--|| CONVERSATION : "指向子会话"
    LEDGER_ENTRY ||--o| DECISION : "同 toolCallId"
    LEDGER_ENTRY ||--o{ SUBAGENT_LINK : "同 parentCallId"

    CONVERSATION {
        string id PK "会话标识，runko 只认不透明字符串"
        string ownerId "不透明用户标识"
    }
    LEDGER_ENTRY {
        string conversationId PK
        int    seq            PK "归属仲裁分配"
        string payload           "RunkoUIMessage JSON"
        int    ts
    }
    DECISION {
        string conversationId PK
        string toolCallId     PK
        string outcome           "allow | deny | answered | timeout"
        string scope             "once | conversation"
        int    decidedAt
    }
    QUEUED_INPUT {
        string conversationId PK
        string id             PK
        int    seq
        json   input
    }
    LEASE {
        string conversationId PK
        string holder
        string leaseToken
        int    seqWatermark
        int    heartbeatAt
    }
    TOOL_TAIL {
        string conversationId PK
        string toolCallId     PK
        string runner
        json   outcome
    }
    SUBAGENT_LINK {
        string childConversationId  PK "唯一子会话标识"
        string parentConversationId    "直接父会话"
        string rootConversationId      "根会话，整树并发计总"
        string parentCallId            "发起这次派生的工具调用 ID"
        string agentName               "角色名"
        int    depth                   "根为 0，默认上限 1"
        string status                  "running | awaiting-human | awaiting-parent | completed | failed | aborted"
        json   escalation              "escalate 模式下待父代答的问题"
        json   usage                   "汇总 token 用量"
        string summary                 "终态精炼摘要或错误说明"
        int    createdAt
        int    settledAt
    }
```

### 2.2 关键取舍：为什么不建单独的 `wait` 关联表

不需要再存一张「父轮正在等哪几个子会话」的关联表，因为账本本身已经给出了精确名单：

- **同步 `spawn-agent` 挂起**：父账本末尾工具部件的 `toolCallId` 直接匹配 `SubagentLink.parentCallId`，查 `getByParentCall(parentId, callId)` 即可。
- **`wait-agent({ agentIds })` 挂起**：父账本末尾工具部件的 `input` 已经经过 zod 校验、携带着精确的 `agentIds`，恢复查表时直接调用 `getMany(agentIds)` 判定是否全部终态。

这样 `agent_subagent_links` 就是唯一的父子关系事实来源，零冗余状态、零双写漂移、天然幂等。

### 2.3 核心契约（`@runko/agent/persistence.ts`）

```ts
export type SubagentStatus =
  | "running"
  | "awaiting-human"
  | "awaiting-parent"
  | "completed"
  | "failed"
  | "aborted";

export interface SubagentEscalation {
  /** 子会话内悬空的 ask-user callId，供父代答后原位结清 */
  childCallId: string;
  question: string;
  options?: string[];
  requestedAt: number;
}

export interface SubagentLink {
  childConversationId: string;
  parentConversationId: string;
  rootConversationId: string;
  parentCallId: string;
  agentName: string;
  depth: number;
  status: SubagentStatus;
  escalation?: SubagentEscalation;
  usage?: Usage;
  summary?: string;
  createdAt: number;
  settledAt?: number;
}

export interface SubagentLinkStore {
  create(link: SubagentLink): Promise<void>;
  get(childConversationId: string): Promise<SubagentLink | undefined>;
  getByParentCall(parentConversationId: string, parentCallId: string): Promise<SubagentLink[]>;
  getMany(childConversationIds: string[]): Promise<SubagentLink[]>;
  listByParent(parentConversationId: string): Promise<SubagentLink[]>;
  listActiveByParent(parentConversationId: string): Promise<SubagentLink[]>;
  countActiveByRoot(rootConversationId: string): Promise<number>;
  updateStatus(
    childConversationId: string,
    patch: Partial<Pick<SubagentLink, "status" | "escalation" | "usage" | "summary" | "settledAt">>,
  ): Promise<boolean>;
  deleteByParent(parentConversationId: string): Promise<void>;
}
```

`Persistence` 新增可选属性 `subagents?: SubagentLinkStore`（与 `tails?: ToolTailStore` 同姿态）。未提供 `subagents` 的旧适配器完全兼容——运行时不会启用完整档子会话。

### 2.4 Kysely 表结构与索引（`@runko/persist-kysely/schema.ts`）

```ts
export const SUBAGENT_LINKS_TABLE = "agent_subagent_links";

export interface SubagentLinksTable {
  child_conversation_id: string; // PK
  parent_conversation_id: string;
  root_conversation_id: string;
  parent_call_id: string;
  agent_name: string;
  depth: number;
  status: string;
  escalation: string | null; // SubagentEscalation JSON
  usage: string | null;      // Usage JSON
  summary: string | null;
  created_at: number;
  settled_at: number | null;
}
```

迁移遵守 `CREATE TABLE IF NOT EXISTS`（只建表、不改旧表），并建三条索引覆盖全部热查询：

1. `(parent_conversation_id, parent_call_id)` —— 同步 `spawn-agent` 恢复查表；
2. `(parent_conversation_id, created_at)` —— `list-agents`、`abort` 级联停止、`GET .../subagents`；
3. `(root_conversation_id, status)` —— `countActiveByRoot` 整树并发闸门。

## 3. 轻档实现（`@runko/core`）与源码改造点

### 3.1 声明层类型

```ts
export type SubagentWorkspaceMode = "inherit" | "overlay" | "isolated";
export type SubagentHitlPolicy = "bubble" | "auto-deny" | "escalate";

export interface SubagentLimits {
  /** 最大嵌套深度，根会话为 0；默认 1（禁子生孙）。 */
  maxDepth?: number;
  /** 整棵会话树（按 rootConversationId）最大并发活跃子代理数；默认 4。 */
  maxConcurrent?: number;
}

export interface SubagentDefinition {
  name: string;
  description: string;
  instructions?: string;
  model?: LanguageModel;
  builtinTools?: BuiltinToolName[] | false;
  tools?: Record<string, Tool>;
  disallowedTools?: string[];
  skills?: Skill[];
  workspaceMode?: SubagentWorkspaceMode;
  forkContext?: boolean;
  hitl?: SubagentHitlPolicy;
  /** maxDepth > 1 时，仅显式为 true 的角色才注入子代理工具。 */
  canSpawnAgents?: boolean;
  maxTurnsPerRun?: number;
  maxContextTokens?: number;
  /** 单次运行预算上限（毫秒）；不套用普通工具默认的 2m。 */
  timeoutMs?: number;
}

export function defineSubagent(def: SubagentDefinition): SubagentDefinition {
  return def;
}
```

`AgentDefinition` 增加两个可选字段：`subagents?: SubagentDefinition[]` 与 `subagentLimits?: SubagentLimits`。

### 3.2 必须同步修掉的四个 core 接缝

1. **按调用隔离 `DerivedDataCollector`**：`runtime.ts` 的 `createDerivedDataCollector()` 假定不会在并发 `executeToolCall` 间共享。在 `loop.ts` 的并发结算批里，需要为每次调用隔离收集器（子代理内部各自创建独立的 `Session`、`DerivedDataCollector`、`SessionReadState`），防止文件变更或计划更新互相串台。
2. **新增 `Tool.concurrentSafe?: boolean`**：`loop.ts` 原本只凭 `pending.every((call) => opts.tools[call.toolName]?.readOnly === true)` 判定并行结算。新增 `concurrentSafe` 后，同一步多个 `spawn-agent`（或 `overlay`/`isolated` 隔离写入的子代理）可以并行结算，无需把可写子代理误标成 `readOnly: true`。
3. **新增 `Tool.managedTimeout?: boolean`**：`loop.ts` 当前仅对 `waitsForPerson: true` 豁免 `SessionOptions.toolTimeoutMs`（默认 `2m`）。将判断放宽为「`waitsForPerson === true || managedTimeout === true`」，让 `spawn-agent` / `wait-agent` 由子代理自己的预算或挂起机制控盘，不被 `2m` 误杀。
4. **独立归集 `subagentUsage`**：`RunkoMessageMetadata` 新增 `subagentUsage?: Usage` 累加本轮派生子代理消耗。**严禁把子代理输入 token 加进 `lastStepInputTokens`**，否则[上下文压缩](../../engine/tech/compaction.md)会误以为父会话窗口已经爆满而反复无效触发压缩。

### 3.3 `forkContext` 与单账本 `RunkoDataParts`

- **`forkContext: true`**：取父会话当前 `deriveActiveMessages(messages)` 中当前 step 之前的消息数组（浅拷贝隔离，不共享可变数组）作为子 `Session` 的 `resume.messages` 只读前缀。若子代理未覆写模型和基础指令，可命中服务商的[前缀缓存](../../../terms.md)。
- **新增两个 data 部件（`state.ts`）**：

```ts
const subagentProgressDataSchema = z.object({
  callId: z.string(),
  childConversationId: z.string(),
  agentName: z.string(),
  phase: z.enum(["started", "running", "awaiting-human", "awaiting-parent", "completed", "failed", "aborted"]),
  text: z.string(),
});

const subagentRefDataSchema = z.object({
  callId: z.string(),
  childConversationId: z.string(),
  agentName: z.string(),
  status: z.enum(["running", "awaiting-human", "awaiting-parent", "completed", "failed", "aborted"]),
  durationMs: z.number().optional(),
  usage: usageMetadataSchema.optional(),
});
```

`subagent-progress` 只走 `transient: true` 直播帧（不进 `UIMessage.parts`、不落账本）；`subagent-ref` 为持久部件，随消息落盘供前端折叠卡与回放使用。

## 4. 完整档编排（`@runko/agent`）：五件套、同节点亲和与挂起恢复

### 4.1 子代理五件套装配与前缀缓存纪律

在 `runtime/turn.ts` 的 `buildAgentDefinition()` 里按条件装配：

- 判定条件：`ctx.agent.subagents`（或 `preparation` 覆盖）非空，且 `ctx.persistence.subagents !== undefined`，且 `depth < maxDepth && (depth === 0 || role.canSpawnAgents === true)`。
- **固定 `tools` 列表**：只要满足上述条件，从第 1 轮起一次性把[子代理五件套](../../../terms.md)全部放进 `tools` 列表，**会话中途绝不增删**。静态 `<available_subagents>` 清单按角色 `name` 升序拼入系统提示，保证前缀逐字节稳定。
- **`list-agents` 防轮询**：在 `ActiveTurn` 上维护 `consecutiveListAgentCalls: number`（调任何其他工具即清零）。若 `list-agents` 返回的活跃子代理全部处于 `running` 且该计数 `>= 2`，响应末尾附带显式提示：「All listed subagents are still running. Call `wait-agent` to suspend until they finish instead of polling `list-agents`.」。
- **`stop-agent` 自保护**：`agentId` 必填（单个 `childConversationId` 或 `"all"`）。若 `agentId === conversationId`，拒绝执行并返回指导性错误。
- **整树并发闸门**：`spawn-agent` 执行前校验 `await persistence.subagents.countActiveByRoot(rootConversationId) < maxConcurrent`；超限返回可行动拒绝信息（含当前活跃数与上限），不抛出未捕获异常。

### 4.2 同节点亲和与 `SubagentDispatcher`

默认实现强制遵守[同节点亲和](../../../terms.md)硬要求：

```ts
export interface SubagentDispatcher {
  /** 在目标执行体启动子会话（Node 多副本固定为本进程同节点直调）。 */
  launchChild(link: SubagentLink, input: TurnInput): Promise<void>;
  /** 子会话到达终态或进入 awaiting-parent 后，尝试唤醒父会话。 */
  notifyParent(parentConversationId: string, childConversationId: string): Promise<void>;
  /** 停止一个活跃子会话（同节点直接调本地 abort；跨实例走 RPC/停止标记）。 */
  stopChild(childConversationId: string, reason: string): Promise<void>;
}
```

- **默认 `localDispatcher`（Node 单进程 / Docker / k8s 多副本）**：
  - `launchChild` 直接在本进程 `runtime.enqueue(childId, input)`，不经任何跨节点调度或选主 RPC；
  - `notifyParent` 直接在本进程调 `advance(ctx, parentId)`；
  - `stopChild` 直接在本进程调 `runtime.abort(childId, reason)`（若该子会话因交权/恢复已在别的副本上，则回落写停止标记）。
- **平台路由型宿主（可注入覆盖）**：
  - **Cloudflare Durable Object**：`launchChild` 通过 `env.CONVERSATION.get(idFromName(childId))` 发起 RPC，天然在独立 DO 并行；`notifyParent` RPC 回调父 DO 的 `onSubagentSettled(childId)` 调 `advance(parentId)`；父 DO `alarm()` 定时核对 D1 `agent_subagent_links` 防 RPC 丢失。
  - **Vercel Functions**：`launchChild` 触发异步 HTTP/Queue 请求，父函数立即 `suspend("awaiting-subagent")` 退出释放实例；`notifyParent` 触发唤醒端点。

### 4.3 核心流程时序与挂起恢复接线

#### 时序一：Node 多副本（平时同节点亲和 → 挂起跨节点恢复）

```mermaid
sequenceDiagram
    autonumber
    actor U as 用户
    participant NA as 节点 A
    participant NB as 节点 B
    participant DB as Postgres（账本 / 裁决表 / Link）

    U->>NA: 发消息触发复杂任务
    NA->>DB: 写入 SubagentLink(running, depth=1)
    Note over NA: 同节点亲和：直接在节点 A 起子会话
    NA->>NA: 父轮调 wait-agent / 超内存窗口
    NA->>DB: 父轮以 suspended("awaiting-subagent") 落盘
    NA->>DB: 释放父租约

    Note over NA: 子会话跑命令触发审批 review
    NA->>DB: 子裁决表写 pending 行 + Link=awaiting-human
    NA-->>U: 经父流冒泡审批卡片
    NA->>DB: 子会话超窗口挂起，释放子租约

    Note over NA: （节点 A 发版重启下线）
    U->>NB: 3 小时后点「允许」
    NB->>DB: 结清子裁决表（原参数不改）
    NB->>NB: advance(childId) 恢复子会话执行完
    NB->>DB: 落盘子摘要 + 更新 Link=completed
    NB->>NB: advance(parentId)
    NB->>DB: findAnsweredCall 查到 Link 全终态
    NB->>NB: settleAndRun 结清父悬空调用并输出答复
    NB-->>U: 推送父轮最终答复
```

#### 时序二：Cloudflare Durable Object（多 DO 真并行 + RPC + `alarm` 兜底）

```mermaid
sequenceDiagram
    autonumber
    participant PDO as 父 DO
    participant D1 as 共享 D1（agent_subagent_links）
    participant C1 as 子 DO 1
    participant C2 as 子 DO 2

    PDO->>D1: 写入两条 Link(running)
    par 平台路由真并行
        PDO->>C1: stub RPC enqueue(child1)
    and
        PDO->>C2: stub RPC enqueue(child2)
    end
    Note over PDO: 严禁挂 setInterval 轮询
    PDO->>PDO: suspend("awaiting-subagent") 并设 watchdog alarm
    C1->>D1: 更新 Link1=completed（含 summary / usage）
    C1->>PDO: RPC notifyParent(child1)
    Note over PDO: 仍有 Link2 未完，继续休眠
    C2->>D1: 更新 Link2=completed
    C2->>PDO: RPC notifyParent(child2)
    PDO->>PDO: 全部齐活 → settleAndRun 结清并恢复父轮
```

#### `findAnsweredCall()` 三路优先级与 `awaiting-subagent` 解耦

在 `packages/agent/src/runtime/queue.ts` 中：

1. **三路查表顺序**：
   - 第 1 路：`persistence.tails`（[交权](../../../terms.md)[工具收尾](../../../terms.md)）；
   - 第 2 路：**`persistence.subagents`**（识别悬空 `spawn-agent` 与 `wait-agent`：对应全部子会话进入终态 `completed | failed | aborted`，或出现 `awaiting-parent` 上报时，组装 `{ kind: "output", output }` 走 `settleAndRun`，同一步有多个已完结调用时通过 `alsoSettle` 一次性全部结清）；
   - 第 3 路：`persistence.decisions`（审批与 `ask-user`）。
2. **新增 `classifyPendingCalls(tail)` 拆解悬空语义**：
   返回值从布尔升级为四态判别联合：`"none" | "awaiting_human" | "awaiting_subagent" | "mixed"`。
   - `StartOutcome` / `CompactOutcome` 区分 `"awaiting_subagent"` 与 `"awaiting_human"`（避免把等子代理报成「正在等你」）；
   - `subscribe()` 与 `parkedWork()`：只要存在尚未终态的子会话，对外发送 `activity: { active: true }` 保持流在线，不触发「等待人工」通知钩子；
   - `hasUnpushedWork()`：对 `awaiting_subagent`，只有当对应子会话已全部终态（或存在 `awaiting-parent`）时才返回 `true` 让[定时回捞](../../../terms.md)接手，避免空捞。
3. **`SuspendReason` 扩增**：在 `runtime/reasons.ts` 中扩展为 `"timeout" | "handover" | "immediate" | "awaiting-subagent" | "awaiting-parent"`。

## 5. 人在回路、工作区隔离与压缩水合

### 5.1 HITL 三档机制

| 策略 | 实现路径 | 关键保证 |
|---|---|---|
| `bubble`（[审批冒泡](../../../terms.md)） | 子会话 `HumanBridge` 写子 `DecisionStore`；`SubagentBridge` 订阅子会话的 `onApprovalPending` / `onQuestionPending`，向父流推 `data-subagent-progress`（`phase: "awaiting-human"`）并透传父级推送；前端审批提交带上 `childConversationId` 直达 `submitDecision(childId, callId, decision)` | `conversation_grants` 查时先查子会话、未命中再只读回查父/根会话；子内新授权仅写子会话，绝不反向扩大父权限 |
| `auto-deny` | 子会话装配 `onApproval` 包装器，把 `review` 直接转为 `deny` 并附说明文案；关闭子会话 `ask-user` | 绝不创建 pending 裁决行，后台任务不会挂死 |
| `escalate` | 替换子会话的 `ask-user` 实现：把问题写入 `SubagentLink.escalation`、状态置 `"awaiting-parent"`，调 `ctx.suspend("awaiting-parent")` 挂起并 `notifyParent`；父模型调用 `message-agent` 回复时，bridge 自动将该文本转成子会话悬空调用的 `Settlement({ kind: "output", output })` 并 `advance(childId)` | 子代理问题先由父模型消化，答不了再由父统一问真人 |

### 5.2 工作区隔离实现

`PrepareTurnContext` 增加可选字段：

```ts
subagent?: {
  parentConversationId: string;
  rootConversationId: string;
  agentName: string;
  depth: number;
  workspaceMode: SubagentWorkspaceMode;
  hitl: SubagentHitlPolicy;
  /** 仅同节点亲和运行时传入，供宿主零拷贝构造 new OverlayFS(parentFs)。 */
  parentFs?: RunkoFS;
};
```

- `inherit`：宿主直接复用父工作区只读面，配合 `READ_ONLY_TOOLS` 零拷贝并行。
- `overlay`：同节点直接 `new OverlayFS(ctx.subagent.parentFs)`。子代理结束时调 `@runko/virtual-fs` 新增的 `mergeOverlay(base, overlay)`，若目标路径在子运行期间未被父层改动则可安全应用 diff；若有重叠修改则输出冲突列表交由父会话裁决。
- `isolated`：云沙盒宿主在 `prepareTurn` 创建同沙盒 `git worktree` 或基于快照派生独立沙盒，子代理终态时把 branch / diff 摘要写回 `SubagentLink.summary` 并清理或休眠子沙盒。

### 5.3 压缩水合（Rehydration）

`packages/core/src/compaction/rehydrate.ts` 的 `RehydrateSurface` 增加可选方法：

```ts
listActiveSubagents?: () => Promise<Array<{ agentId: string; agentName: string; status: string }>>;
```

`@runko/agent` 在装配压缩上下文时注入读取 `persistence.subagents.listByParent(conversationId)` 的回调，仅水合未终态及最近可续聊子代理的 ID/角色/状态。平时每步 system prompt 零变动、吃满前缀缓存；压缩后父模型依然记得所有活跃 `agentId`。

## 6. 级联停止、交权与崩溃恢复边界

- **[级联停止](../../../terms.md)**：`runtime.abort(parentId)` 除中止父轮与清空父[待发队列](../../../terms.md)外，递归查 `listActiveByParent(parentId)` 对每个子会话调 `dispatcher.stopChild(childId, ABORT_REASON_USER)`；同节点下是本地 `AbortController` 毫秒级生效。`stop-agent` 复用同一条链路，并在停止时将 `SubagentLink.status` 更新为 `"aborted"`。
- **[交权](../../../terms.md)**：节点下线时，处于 `awaiting-subagent` 挂起态的父会话零成本交出；同节点上仍在运行的子会话按现有交权流程切给接手节点。接手节点跑完子会话后，经共享数据库里的 `SubagentLink` 唤醒父会话。
- **崩溃恢复（`recover`）**：`recover()` 给孤儿子会话补「已中断」标记时，顺手把对应 `SubagentLink` 置为 `"aborted"` 并调用 `dispatcher.notifyParent(link.parentConversationId, link.childConversationId)`。若父会话此刻正在挂起等它，会立即醒来拿到中断报告，绝不永久死等。

## 7. 取舍与已知限制

1. **不做跨节点主动派发器**：Node 多副本严格走[同节点亲和](../../../terms.md)。只有未来出现大量重 CPU/WASM 批处理需求时，才考虑在宿主侧引入外部队列消费。
2. **`overlay` 挡不住真实本机 shell 直写磁盘**：使用 `localExec`（非物化模式）时，子代理命令会直接写真实目录；此场景应切到物化执行或 `isolated`（`git worktree`）。
3. **Cloudflare DO 唤醒存在最坏延迟**：跨 DO 完工通知走 stub RPC，若遭遇平台短暂抖动或驱逐丢包，最多延迟一个 `watchdogInterval`（缺省 `"1m"`）由父 DO 的 `alarm()` 扫描 D1 自愈。
4. **用量归集与压缩水位分离**：`subagentUsage` 仅用于账单与展示，不计入父会话 `lastStepInputTokens`，避免子代理消耗虚高触发父会话提前压缩。
5. **多层嵌套前端展示**：放开 `maxDepth > 1` 时，前端子账本抽屉建议基于 `rootConversationId` 拉平按缩进树展示，避免多层弹窗套娃。

---

# 附录

## 附录 A：L3 `.agents/agents/*.md` 解析规范

与 `loadSkillFromDirectory` 保持同构：`loadAgent`（及 `loadAgentFromFS`）扫描目录下 `agents/*.md` 或 `.agents/agents/*.md`，解析 YAML frontmatter 后装配进 `AgentDefinition.subagents`：

| frontmatter 字段 | 映射到 `SubagentDefinition` | 说明 |
|---|---|---|
| `name` | `name` | 缺省取文件名（去 `.md`） |
| `description` | `description` | 必填，用于 `<available_subagents>` |
| `model` | `model` | `"inherit"` 表示省略（继承父模型）；其余按 AI SDK Gateway 字符串处理 |
| `workspaceMode` | `workspaceMode` | `"inherit" \| "overlay" \| "isolated"` |
| `hitl` | `hitl` | `"bubble" \| "auto-deny" \| "escalate"` |
| `tools` / `disallowedTools` | `builtinTools` / `disallowedTools` | 白名单与黑名单；与现有工具名一致 |
| `canSpawnAgents` | `canSpawnAgents` | 缺省 `false` |
| `maxTurnsPerRun` | `maxTurnsPerRun` | 缺省 `20` |
| Markdown 正文 | `instructions` | 原样作为子代理系统指令 |

> `loadAgentFromFS` 仅解析纯数据 frontmatter 与指令文本，不动态 `import()` 任意 TS 工具代码（与 `skills/` 边界一致）。

## 附录 B：接入层公开端点草案（chat 应用）

与模型使用的 `list-agents` 分离，前端直接通过 HTTP 接口查询与按需订阅：

- **`GET /api/chat/conversations/:id/subagents`**：读取 `SubagentLinkStore.listByParent(id)`（或按 `rootConversationId` 返回整树），产出 `{ subagents: SubagentSummary[] }`，包含 `childConversationId`、`parentConversationId`、`parentCallId`、`agentName`、`depth`、`status`、`usage`、`summary`、`escalation`、`createdAt`、`settledAt`。
- **`GET /api/chat/conversations/:childId/stream`**：复用既有直播与回放端点，校验调用者拥有对应 `rootConversationId` 权限即可点开任意子代理抽屉按需回放或直播。
- **`POST /api/chat/conversations/:childId/approvals/:callId`**：复用既有审批端点，前端冒泡卡片直接把请求发往 `childConversationId`（而非父会话 ID）。
