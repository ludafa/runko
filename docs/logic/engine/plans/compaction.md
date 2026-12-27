---
title: "上下文压缩（compaction）— 施工进展"
slug: compaction
view: 施工
layer: 逻辑层
module: 执行引擎
packages: ["@runko/core", "@runko/agent"]
tags: ["上下文压缩", "token 预算", "历史裁剪", "上下文水合"]
related: ["logic/engine/features/compaction.md", "logic/engine/tech/compaction.md", "architecture/plans/agent-kernel.md", "logic/orchestration/plans/single-ledger.md"]
---
# 上下文压缩（compaction）— 施工进展

> 状态：方案已全面重写（2026-12-26）· 阶段：**C0（文档与术语）已就绪，待拍板后开工**。
> 相关：[功能手册](../features/compaction.md) · [技术方案](../tech/compaction.md)。
> 前置依赖：[single-ledger](../../orchestration/plans/single-ledger.md)（已交付）· [suspend-resume](../../orchestration/plans/suspend-resume.md)（已交付）· [handover](../../orchestration/plans/handover.md)（已交付）。
> 回填目标（C6）：[plans/core-sdk](./core-sdk.md) 变更记录 · [plans/verification](../../../misc/plans/verification.md) 用例 · [tech/chat-webapp](../../../ingress/tech/chat-webapp.md) 与 [features/chat-webapp](../../../ingress/features/chat-webapp.md) · [overview](../../../overview.md)。

## 开工前待拍板的 4 件事

| # | 问题 | 建议默认 | 影响面 |
|---|---|---|---|
| **Q1** | 首发范围：一次做完框架 + chat 应用，还是先交付框架内核（`core` + `agent`）再接应用？ | **分 PR 交付，同一批完成**：先合 `C1–C4`（核心引擎 + 轮编排），验收稳定后接着合 `C5`（chat 应用接入），避免单 PR 过大 | 拆单节奏与测试粒度；核心设计本身不受影响 |
| **Q2** | 文件水合默认档位选 `"paths"`（轻量路径列表）还是 `"content"`（重读最近 5 文件并联动 `readState`）？ | **默认 `"paths"`**，同批实现 `"content"` 可选开关 | 默认值省 I/O、对远端云沙盒延迟友好；宿主按场景一键开启内容重注 |
| **Q3** | 手动 `/compact <text>` 的产品语义：纯作摘要引导指令，还是「引导摘要 + 压完立即执行 `<text>`」？ | **API 拆清 `instructions` 与 `continueWith`**：前端输入裸 `/compact` 走压完即停；输入 `/compact <text>` 默认作为 `continueWith`（并同时透传为摘要重点引导） | 对齐 Antigravity 交互直觉，同时保留程序化 API 的精确控制能力 |
| **Q4** | 可观测性事件接现有 `RuntimeHooks`/`Logger`，还是直接对齐待施工的 `observers`？ | **两步衔接**：`core` 侧通过 chunk 流发出 transient `data-compaction-status`；`agent` 侧先留最小钩子并使字段命名对齐 [可观测性技术方案](../../../architecture/tech/observability.md) | 不因等待 `observability` 工单而阻塞压缩功能交付 |

## 阶段状态与拆单依赖

依赖主链：**C0 → C1 → C2 → C3 → C4 → C5 → C6**（其中 C1–C3 聚焦 `@runko/core`，C4 聚焦 `@runko/agent`，C5 聚焦 `apps/*`）。

| 编号 | 目标 | 涉及包 / 目录 | 主要产出物 | 状态 |
|---|---|---|---|---|
| **C0** | 三份设计文档与术语更新 | `docs/` | 本三件套（features/tech/plans）+ `docs/terms.md` §七 | ✅ 已更新（待 review） |
| **C1** | core 数据模型、投影推导与精准水位 | `@runko/core` | `CompactionMetadata`、`lastStepInputTokens`、`data-compaction-status`、`deriveActiveMessages`、`normalizeModelMessages`、单步真实水位与阈值计算 | 未开工 |
| **C2** | core 摘要引擎、水合与 `session.compact()` | `@runko/core` | `keepRecentTokens` 切点选择、Fork 调用（`toolChoice: "none"` + 降级 + PTL 裁旧重试）、确定性水合（Plan/Skills/Files + `readState` 联动）、`session.compact()` | 未开工 |
| **C3** | core `runTurn` 自动触发、溢出兜底与熔断 | `@runko/core` | `AgentDefinition.compaction`、step 边界自动压缩、`Reactive` 溢出兜底、3 次失败熔断与收敛防抖、`abort`/`handover`/`suspend` 守卫 | 未开工 |
| **C4** | agent 轮编排接入与多宿主验证 | `@runko/agent` · `durable-object` | `TurnPreparation.compaction`、`buildResumeState` 读侧切片优化、`runtime.compact()`（归属抢占 + 守卫 + `continueWith`）、四档持久化与 DO 兼容性测试 | 未开工 |
| **C5** | chat 应用全链路接入 | `apps/chat-shared` · `node-server` · `cloudflare-server` · `web` | `POST /api/chat/conversations/:id/compact`、kubb 重生成、前端 `/compact` 命令、压缩进度态与分隔卡片 | 未开工 |
| **C6** | 真机 / e2e 验收与文档回填 | 全仓 · `docs/` | 缓存命中与长轮多步真机验证、UI 刷新回放 e2e、回填关联文档与 changeset | 未开工 |

---

### C1 · core 数据模型、投影推导与精准水位

**目标**：建立无损 append-only 数据结构、投影转换与准确不飘的 token 水位计算。

**涉及**：`packages/core/src/state.ts`、`packages/core/src/loop.ts`、`packages/core/src/compaction/projection.ts`（新）、`packages/core/src/compaction/tokens.ts`（新）。

**产出物**：
1. `state.ts`：`CompactionMetadata`、`lastStepInputTokens`（`RunkoMessageMetadata` 扩展）、`CompactionStatusData`（`"compaction-status"` transient data 部件）及对应 zod schema。
2. `projection.ts`：`deriveActiveMessages(ledger)` 与 `normalizeModelMessages(messages)`（合并相邻 `user` 消息，不动账本原文）。
3. `tokens.ts`：单步真实水位跟踪 + 改进字符估算（区分 ASCII 与非 ASCII/CJK、计入图片与 `system + tools` 不可缩减开销）+ `triggerTokens` 计算公式；修复 `loop.ts` 中 `contextCalibration` 分母提前包含本步工具输出的问题。

**验收**：覆盖离线验收项 **1–5**。

---

### C2 · core 摘要引擎、确定性水合与 `session.compact()`

**目标**：能独立生成高质量续作摘要、安全选切点并完成工作态水合。

**涉及**：`packages/core/src/compaction/cut-point.ts`、`summarize.ts`、`rehydrate.ts`（均在 core 内部）、`packages/core/src/session.ts`。

**产出物**：
1. `cut-point.ts`：按 `keepRecentTokens` 逆序计算切点，保证覆盖跨度非空且不吞掉本步新注入的 steer 消息；支持 `overflow` 模式下收缩保留尾巴。
2. `summarize.ts`：复用同前缀 + `toolChoice: "none"` 的 Fork 模型调用（不兼容端点自动降级 `tools: undefined`）、结构化六段模板（含放弃路线与错误记录）、PTL 溢出裁旧重试（至多 3 次）、`AbortSignal` 中止支持、内置 `CompactionStrategy` 扩展点。
3. `rehydrate.ts`：确定性提取当前 `PlanStore`、已调用 `load-skill` 清单与近期接触文件路径；支持 `"content"` 模式重读并同步更新 `session.readState`。
4. `session.ts`：对外暴露 `session.compact(opts?)`（含末尾悬空调用 `pending_calls` 守卫）。

**验收**：覆盖离线验收项 **6、10**。

---

### C3 · core `runTurn` 自动触发、溢出兜底与熔断

**目标**：`runTurn` 具备完整自适应压缩能力，同时在极端情况下绝不死循环或损坏账本。

**涉及**：`packages/core/src/agent.ts`（`CompactionConfig`）、`packages/core/src/loop.ts`、`packages/core/src/session.ts`。

**产出物**：
1. `runTurn` 在 Checkpoint A（`drainSteerMessages` 之后）评估水位，达阈值则自动触发压缩，yield transient `data-compaction-status` 帧，append compaction 消息并更新 `lastKnownInputTokens`。
2. `runOneStep` 捕获上下文超限错误时执行至多 1 次 `Reactive` 紧急压缩并重跑本步（回滚半成品占位消息）。
3. 实现 `maxConsecutiveFailures` 熔断与 `compactionBlockedUntilGrowth` 不收敛防抖。
4. 明确校验与 `abortSignal`、`handover`、`suspended`（`settleAndRun` Step 0 之后才进入检查）的边界。

**验收**：覆盖离线验收项 **7–9**，全量 `packages/core` 单测、typecheck 与 lint 通过。

---

### C4 · agent 轮编排接入与多宿主验证

**目标**：让 `@runko/agent` 的长驻、多副本、DO 宿主全部具备完整自动与手动压缩能力。

**涉及**：`packages/agent/src/prepare.ts`、`packages/agent/src/runtime.ts`、`packages/agent/src/runtime/turn.ts`、`packages/agent/src/runtime/compact.ts`（新）、`packages/durable-object` 集成测试。

**产出物**：
1. `TurnPreparation.compaction`：允许宿主在 `prepareTurn` 按轮动态覆盖窗口与策略。
2. `buildResumeState` 优化：基于全量账本算轮号与创建时间后，只切片 `deriveActiveMessages(folded)` 传入 `createSession({ resume })`（确保 `priorMessageCount` 同步对齐）。
3. `AgentRuntime.compact(conversationId, opts?)`：走 `arbitration.acquire` + `TurnRegistry` 占位，拦截 `busy` / `held_by_other` / `awaiting_human` / `unfinished`，写入 compaction 消息并广播 `message` 帧；支持 `continueWith` 复用同一归属直接发起下一轮。
4. 验证 `persist-sqlite` / `postgres` / `mysql` / `mongo` 与 `durable-object` 零改表通过。

**验收**：覆盖多轮落盘与并发归属用例，`packages/agent` 与 `packages/durable-object` 测试全绿。

---

### C5 · chat 应用接入

**目标**：让示例 chat 应用的用户与开发者完整体验到自动压缩与 `/compact`。

**涉及**：`apps/chat-shared`、`apps/node-server`、`apps/cloudflare-server`、`apps/web`。

**产出物**：
1. `chat-shared` 新增 `POST /api/chat/conversations/:id/compact`（含 `holderGate` 转发支持与 409/503 错误映射）+ OpenAPI 与前端 kubb client 重生成。
2. `apps/chat-shared/src/agent/model.ts` 与 `turn-assembly.ts` 为真模型（及可选测试开关）透传 `contextWindow` 与 `compaction` 配置。
3. `apps/web`：输入框支持 `/compact` 与 `/compact <指令或后续要求>`；直播流消费 `data-compaction-status` 展示压缩进度与可随时停止；时间线依据 `metadata.compaction` 渲染「已自动/手动压缩上下文」分隔卡片（展示触发方式、前→后 token 估算、耗时、可展开摘要与附带的 `instructions`）。

---

### C6 · 端到端验收与文档回填

**目标**：真机验证缓存行为与长任务续作，并完成关联文档回填与 changeset。

**产出物**：
1. 跑通下方验收矩阵第 **11–13** 项（真机验证按仓库凭证门控约定执行）。
2. 回填 `docs/logic/engine/plans/core-sdk.md`、`docs/misc/plans/verification.md`、`docs/ingress/tech/chat-webapp.md`、`docs/ingress/features/chat-webapp.md` 与 `docs/overview.md`。
3. 生成对应包的 `.changeset/*.md`。

---

## 验收项矩阵

| # | 名称 | 类型 | 做法 | 通过标准 |
|---|---|---|---|---|
| 1 | 投影过滤与切点 | 离线单测 | 构造含 compaction 消息的 `RunkoUIMessage[]`，断言 `deriveActiveMessages` 输出 | 摘要在首；`upToMessageId`（含）之前被排除；保留尾巴与后续消息完整；顺序严格一致 |
| 2 | 链式压缩 | 离线单测 | 账本含两条 compaction 消息（旧 `cp1` + 新 `cp2`） | 投影只认 `cp2`；`cp1` 不进模型上下文，但原样留在全量账本中 |
| 3 | 转换与角色规整 | 离线单测 | 对 `[cp(user), u_next(user)]` 等场景过 `convertToModelMessages` + `normalizeModelMessages` | 相邻 `user` 正确合并；无 data 部件泄漏；工具调用与结果配对完整 |
| 4 | 多步 turn 水位准确性 | 离线单测 | Mock 多步 `streamText`（5 步，每步 30k `inputTokens`） | `metadata.lastStepInputTokens` 为 ~30k（非累加 150k）；阈值判据以单步为准、不误触发 |
| 5 | `buildResumeState` 切片对齐 | 离线单测 | 跨多轮落盘后经 `agent` 驱动继续对话 | 喂给 core 的历史按最新切点切片，收尾 `messagesToPersist` 不漏写、不重写旧消息 |
| 6 | Fork 缓存保留与 PTL 重试 | 离线单测 | 校验 Fork `streamText` 入参；首次注入上下文超限错误 | Fork 保留原 `tools` 且设 `toolChoice: "none"`；PTL 时裁掉最旧消息重试并最终成功 |
| 7 | `Reactive` 溢出兜底 | 离线单测 | 未达预设阈值时让某步返回 413/超限错误 | 自动回滚半成品占位消息、执行 `overflow` 压缩并重跑本步成功；每步至多触发 1 次 |
| 8 | 熔断与不收敛防抖 | 离线单测 | ① 连续 3 次让 Fork 抛错；② 压缩后 `tokensAfter >= triggerTokens` | ① 第 3 次后熔断，不再调摘要模型；② 不收敛后暂停再次自动压缩直到新增量达标 |
| 9 | 并发与状态守卫 | 离线单测 | 压缩中 `abort` / `handover`；`suspended` / `handed-over` 态调 `compact()`；本步含 `steer` | 中止后账本零新增 compaction 消息；悬空/待接手态拒绝压缩；本步 `steer` 保留在尾巴 |
| 10 | 确定性水合联动 `readState` | 离线单测 | 先 `read-file` 再触发压缩（`"content"` 模式），随后模型直接 `edit-file` | 水合块含最新 `PlanStore`、已加载 skill 与文件内容；`edit-file` 直接成功不被 `read-before-write` 拒单 |
| 11 | 单轮长任务续作 | 真机验证 | 用真实模型跑多步读取+修改任务跨过压缩阈值，追问进度与踩坑 | 自动触发压缩后成功续作并完成任务，不重复走已放弃的错误路径 |
| 12 | 前缀缓存经济性 | 真机验证 | 观测 Fork 调用与压缩前后轮次的 `cachedInputTokens` | Fork 调用命中旧前缀缓存（`cachedInputTokens > 0`）；压缩后首轮冷写、次轮回暖 |
| 13 | UI 回放与 `/compact` | e2e 验证 | 压缩后刷新页面；分别测 `/compact` 与 `/compact <任务>` | 时间线完整无丢失，分隔卡片区分 auto/manual 且可展开摘要；两种斜杠命令行为符合预期 |

## 施工硬约束

以下六条由[技术方案](../tech/compaction.md)定死，施工期不得打破：

1. **持久化零改表**：绝不为 compaction 给 `agent_ledger` 加 `kind` 列或新增表，始终以标准 `RunkoUIMessage` 追加落盘。
2. **账本严格 append-only**：绝不原地修改或删除 `session.messages` 里的历史消息，保证 `messagesToPersist` 与并发断线续传不乱序。
3. **禁止用累加 `usage.inputTokens` 判水位**：水位追踪与恢复必须使用单步真实 `inputTokens`（`lastStepInputTokens`）。
4. **悬空调用与交权态绝不压缩**：账本末尾存在悬空调用（`suspended`）或 `handed-over` 标记时严禁写入 compaction 消息。
5. **失败与中断零污染**：Fork 失败、超时、被 `abort` 或被 `handover` 打断时，绝不写入任何压缩检查点。
6. **低频大动作与保前缀缓存**：两次压缩之间严格保持历史与前缀不变；禁止在暖缓存期每步零散修剪历史消息。

## 变更记录

- **2026-12-26**：参照 Claude Code、OpenAI Codex CLI 与 Google Antigravity 实践重写三件套方案（v2）与术语表 §七：将压缩核心从原 `node-server` 下沉至 `@runko/core` + `@runko/agent`；支持单轮 step 边界压缩与溢出兜底；用零改表的 `RunkoUIMessage` + `upToMessageId` 替代旧 `kind` 列 + `upToSeq`；修复多步 `usage.inputTokens` 累加水位缺陷；补入确定性[上下文水合](../../../terms.md)、PTL 裁旧重试、[压缩熔断](../../../terms.md)与多宿主守卫，并重拆 C0–C6 施工计划。
- **2026-07-15**：从旧编号文档迁入 `features` / `tech` / `plans` 三视角结构（初稿，未开工）。
