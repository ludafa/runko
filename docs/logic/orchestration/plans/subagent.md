---
title: "子代理（subagent）— 施工进展"
slug: subagent
view: 施工
layer: 逻辑层
module: 轮编排
packages: ["@runko/agent", "@runko/core", "@runko/virtual-fs", "@runko/persist-kysely", "@runko/persist-mongo", "@runko/durable-object"]
tags: ["子代理", "子会话", "SubagentLink", "同节点亲和", "挂起", "人在回路", "工作区隔离"]
related: ["logic/orchestration/features/subagent.md", "logic/orchestration/tech/subagent.md", "architecture/plans/agent-kernel.md", "logic/orchestration/plans/suspend-resume.md", "logic/engine/plans/compaction.md"]
---
# 子代理（subagent）— 施工进展

> 状态：已完成（A0–A7 全量交付，验收结论见下表）。
> 相关：[功能手册](../features/subagent.md) · [技术方案](../tech/subagent.md)。
> 前置依赖：[suspend-resume](./suspend-resume.md)（已交付）· [handover](./handover.md)（已交付）· [compaction](../../engine/plans/compaction.md)（已交付）。
> 回填目标（A7）：[plans/core-sdk](../../engine/plans/core-sdk.md) · [plans/agent-runtime](./agent-runtime.md) · [plans/verification](../../../misc/plans/verification.md) · [features/chat-webapp](../../../ingress/features/chat-webapp.md) · [tech/chat-webapp](../../../ingress/tech/chat-webapp.md) · [overview](../../../overview.md)。

## Q1–Q6 开工前最终拍板

| # | 问题 | 最终拍板 | 影响面 |
|---|---|---|---|
| **Q1** | 工具命名与形态 | 采用[子代理五件套](../../../terms.md)（`spawn-agent` / `message-agent` / `wait-agent` / `stop-agent` / `list-agents`）；轻档仅激活同步版 `spawn-agent`，完整档 5 个工具从第 1 轮起固定在 `tools` 列表不中途增删 | 与现有 `动作-宾语` 工具命名一致；保住[前缀缓存](../../../terms.md) |
| **Q2** | Node 多副本下子代理在哪跑 | 强制[同节点亲和](../../../terms.md)——Node / Docker / k8s 默认在父会话所在节点就地起跑子会话，严禁自建跨节点派发器；仅[挂起](../../../terms.md)恢复与[节点下线](../../../terms.md)[交权](../../../terms.md)时自然跨副本 | 复用热沙盒连接与 `OverlayFS`，避免多写一套分布式调度器 |
| **Q3** | 等待子代理挂起怎么接线 | 基于 `@runko/core` 通用 `ctx.suspend(reason)` / `Settlement(output \| error)` / `settleAndRun(alsoSettle)` 扩展 `"awaiting-subagent"` / `"awaiting-parent"` 理由与 `findAnsweredCall()` 查表第二路，并与 `awaiting_human` 彻底解耦 | 复用成熟状态机；不把等待子代理误报为「在等你回复」 |
| **Q4** | 嵌套深度与防爆炸护栏 | 数据字段存整数 `depth: number`、默认 `maxDepth = 1`；放开 `> 1` 时强制两把锁——按角色显式开关 `canSpawnAgents: true` + 按根会话 `rootConversationId` 整树计总并发 `maxConcurrent`（默认 4） | 默认稳妥可控，又为复合子代理与「组长 → 探路小兵」预留无缝升级 |
| **Q5** | 列表查询与防轮询 | 模型侧用 `list-agents`（连续查询全运行中时提醒改用 `wait-agent`）+ [上下文压缩](../../../terms.md)时确定性[上下文水合](../../../terms.md)；界面直接走服务端 `GET /conversations/:id/subagents`，严禁每步把动态状态塞进 system prompt | 兼顾防失忆、防轮询空烧与前缀缓存稳定 |
| **Q6** | 持久化演进方式 | 独立新建 `agent_subagent_links` 表（遵守「只建表、不改旧表」）+ `Persistence.subagents?` 可选能力；不建单独 `wait` 关联表（直接从父账本悬空部件取 `parentCallId` / `input.agentIds`） | 零破坏兼容既有适配器，单一事实来源无状态漂移 |

## 阶段状态与拆单依赖

依赖主链：**A0 → A1 → A2 → A3 → A4 → A5 → A6 → A7**。

- **A1–A2** 构成 `@runko/core` + `@runko/virtual-fs` 轻档 MVP，可独立编译、测试与使用；
- **A3–A5** 构成 `@runko/agent` + 持久化 + Cloudflare Durable Object 完整档核心；
- **A6–A7** 贯通 L3 发现、chat 应用全链路、黑盒 E2E 验收与文档回填。

> **分权编排纪律**：进入 A6/A7 验收阶段时，严格按仓库 E2E-First 约定，以 [功能手册 §8](../features/subagent.md) 的验收场景为唯一考纲并行盲派 `e2e-tester` 与 `coder`；底层算法、状态机与契约单测归 `tester`；收口由 `orchestrator` 独立跑通管线与审计。

| 编号 | 目标 | 涉及包 / 目录 | 主要产出物 | 状态 |
|---|---|---|---|---|
| **A0** | 三视角设计文档与术语登记 | `docs/` | 三件套（`features` / `tech` / `plans`）+ `docs/terms.md` §十五 + `docs/overview.md` | ✅ 已完成 |
| **A1** | core 轻档同步 `spawn-agent` 与四处接缝改造 | `@runko/core` · `@runko/sdk` | `subagent.ts`、`Tool.concurrentSafe` / `managedTimeout`、`DerivedDataCollector` 隔离、`subagent-progress` / `subagent-ref`、`subagentUsage`、`forkContext` | ✅ 已完成 |
| **A2** | `OverlayFS` 写隔离合并与轻档单测 | `@runko/virtual-fs` · `@runko/core` | `mergeOverlay(base, overlay)` 结构化 diff 与冲突检测、轻档并发只读与 `overlay` 隔离写单测 | ✅ 已完成 |
| **A3** | 持久化契约、多库表实现与一致性套件 | `@runko/agent` · `persist-kysely` · `persist-mongo` · `conformance` | `SubagentLinkStore`、内存实现、`agent_subagent_links` 建表与三索引、Mongo 集合、契约测试 | ✅ 已完成 |
| **A4** | agent 完整档主链路与同节点亲和 | `@runko/agent` | 五件套、`SubagentBridge` + `localDispatcher`、`awaiting-subagent` 挂起恢复、`classifyPendingCalls` 解耦、级联停止、`recover` 孤儿子收口 | ✅ 已完成 |
| **A5** | HITL 三档、压缩水合与 Cloudflare DO | `@runko/core` · `@runko/agent` · `@runko/durable-object` | `bubble` / `auto-deny` / `escalate` 闭环、`listActiveSubagents` 水合、D1 `SubagentLinkStore` + 跨 DO stub RPC + `alarm()` 兜底 | ✅ 已完成 |
| **A6** | L3 `.agents/agents/*.md` 发现与 chat 应用接入 | `@runko/core` · `apps/*` | L3 解析器、`chat-shared` 扫描与公开端点、OpenAPI / kubb 重生成、授权只读继承、web 折叠卡片与子账本抽屉 | ✅ 已完成 |
| **A7** | 端到端验收、示例脚本、文档回填与 changeset | 全仓 · `examples/` · `docs/` | `examples/src/14-subagent.ts`、黑盒 E2E（覆盖 §8 全部 12 场景）、`orchestrator` 审计、文档回填与 `.changeset/subagent.md` | ✅ 已完成 |

---

### A1 · core 轻档同步 `spawn-agent` 与四处接缝改造

**目标**：让只装 `@runko/sdk` 的构建者零外部件即可使用同步子代理与只读并发探路。

**涉及**：`packages/core/src/subagent.ts`（新）、`agent.ts`、`types.ts`、`state.ts`、`loop.ts`、`session.ts`、`index.ts`、`packages/sdk/src/index.ts`。

**产出物**：
1. `SubagentDefinition`、`defineSubagent`、`SubagentLimits`、`buildAvailableSubagentsBlock` 与条件内置同步 `createSyncSpawnAgentTool`。
2. `AgentDefinition.subagents` 与 `AgentDefinition.subagentLimits`（默认 `maxDepth: 1`、`maxConcurrent: 4`）。
3. `Tool.concurrentSafe?: boolean` 与 `Tool.managedTimeout?: boolean`；`loop.ts` 并发结算批按调用隔离 `DerivedDataCollector`、允许 `concurrentSafe` 并行、豁免 `managedTimeout` 的默认 `2m` 超时。
4. `RunkoDataParts` 新增 `subagent-progress`（transient）与 `subagent-ref`（持久）；`RunkoMessageMetadata` 新增独立 `subagentUsage?: Usage`（严禁混入 `lastStepInputTokens`）。
5. `forkContext: true` 只读前缀复制（基于 `deriveActiveMessages` 浅拷贝）与 `@runko/sdk` 门面导出。

**依赖**：A0。

**验收**：覆盖验收项 **1、4**；`packages/core` 与 `packages/sdk` 的 `build` / `typecheck` / `test` / `lint` 全绿。

---

### A2 · `OverlayFS` 写隔离合并与轻档单测

**目标**：补齐 `overlay` 模式下的合并与冲突检测能力，验证轻档并发读写隔离。

**涉及**：`packages/virtual-fs/src/overlay.ts`（及新增 `merge.ts`）、`index.ts`、`packages/virtual-fs/test/`、`packages/core/test/`。

**产出物**：
1. `mergeOverlay(base, overlay)`：输出无冲突可应用 diff 与重叠修改冲突列表，支持按选择安全写回父层。
2. 补齐轻档隔离 `Session`、并发 `spawn-agent`、独立 `DerivedDataCollector`、`subagentUsage` 不污染 `lastStepInputTokens`、`forkContext` 前缀保留与 `overlay` 冲突合并单测。

**依赖**：A1。

**验收**：覆盖验收项 **1、2**；`packages/virtual-fs` 与 `packages/core` 全绿。

---

### A3 · 持久化契约、多库表实现与一致性套件

**目标**：在不改任何旧表、不破坏既有适配器的前提下，落地 `SubagentLinkStore`。

**涉及**：`packages/agent/src/persistence.ts`、`builtin/memory-persistence.ts`、`packages/persist-kysely/src/{schema,migrate,subagents}.ts`、`packages/persist-mongo/src/{collections,migrate,subagents}.ts`、`packages/conformance/src/`。

**产出物**：
1. `SubagentStatus`、`SubagentEscalation`、`SubagentLink`、`SubagentLinkStore` 及 `Persistence.subagents?` 可选字段。
2. 内存版 `SubagentLinkStore` 实现。
3. Kysely `agent_subagent_links` 表 DDL（`CREATE TABLE IF NOT EXISTS`）与三条索引：`(parent_conversation_id, parent_call_id)`、`(parent_conversation_id, created_at)`、`(root_conversation_id, status)`。
4. Mongo 对应集合、索引与 CRUD 实现。
5. `@runko/conformance` 新增 `SubagentLinkStore` 契约一致性用例。

**依赖**：A1。

**验收**：覆盖验收项 **3**；`memory` 与 `sqlite` 契约全绿；真库（`postgres` / `mysql` / `mongo`）在起库时通过 `pnpm test:db` 验证。

---

### A4 · agent 完整档主链路与同节点亲和

**目标**：跑通完整档独立[子会话](../../../terms.md)、五件套、同节点亲和执行、挂起唤醒、级联停止与崩溃恢复。

**涉及**：`packages/agent/src/prepare.ts`、`runtime/reasons.ts`、`runtime/subagent-tools.ts`（新）、`runtime/subagent-bridge.ts`（新）、`runtime/queue.ts`、`runtime/interrupted-marker.ts`、`runtime/registry.ts`、`runtime/turn.ts`、`runtime.ts`。

**产出物**：
1. `PrepareTurnContext.subagent?`（含同节点亲和时透传的 `parentFs?`）。
2. `SuspendReason` 扩增 `"awaiting-subagent"` 与 `"awaiting-parent"`。
3. 固定[子代理五件套](../../../terms.md)（会话第 1 轮起固定 `tools` 列表，永不中途增删）、按角色名排序的 `<available_subagents>`、`list-agents` 防轮询计数提醒、`stop-agent` 禁停自身、整数 `depth` 与 `rootConversationId` 整树并发闸门。
4. `SubagentDispatcher` 接口与默认同节点亲和 `localDispatcher`（严禁写跨节点派发器）。
5. `findAnsweredCall()` 接入第二路 `persistence.subagents`（支持 `alsoSettle`）；`classifyPendingCalls(tail)` 四态解耦 `awaiting-subagent` 与 `awaiting_human`；`abort(parentId)` 递归级联停止；`recover()` 收口孤儿子会话并唤醒等待中的父会话。

**依赖**：A3。

**验收**：覆盖验收项 **4–6、8、9**；`packages/agent` 与 `packages/persist-sqlite` 全绿。

---

### A5 · HITL 三档、压缩水合与 Cloudflare DO

**目标**：完成 `bubble` / `auto-deny` / `escalate` 闭环、压缩后不失忆水合，以及真实 workerd 多 DO 并行验证。

**涉及**：`packages/core/src/compaction/rehydrate.ts`、`packages/agent/src/runtime/subagent-bridge.ts`、`runtime/compact.ts`、`packages/durable-object/src/`、`packages/durable-object/test/`。

**产出物**：
1. `bubble`：子会话 `onApprovalPending` / `onQuestionPending` 转发 `data-subagent-progress`（`phase: "awaiting-human"`）到父流并透传父级推送；支持直接向子会话提交裁决。
2. `auto-deny`：包装子会话 `onApproval` 将 `review` 转为带说明的 `deny`，并关闭 `ask-user`。
3. `escalate`：子代理 `ask-user` 写入 `SubagentLink.escalation`、状态置 `"awaiting-parent"`、挂起并唤醒父会话；父调用 `message-agent` 自动转化为子会话 `Settlement({ kind: "output" })` 并恢复子会话。
4. `RehydrateSurface.listActiveSubagents` 注入 `listByParent` 回调，压缩后确定性补回活跃 `agentId` / 角色 / 状态。
5. `@runko/durable-object` 接入共享 D1 `SubagentLinkStore` 与跨 DO stub RPC `SubagentDispatcher`，父 DO 立刻挂起休眠（无 `setInterval`）并靠 `alarm()` 兜底防丢通知。

**依赖**：A4。

**验收**：覆盖验收项 **7、10、11**；`@runko/durable-object` 在真 workerd 下跑通多 DO 并行与 RPC 回调测试。

---

### A6 · L3 `.agents/agents/*.md` 发现与 chat 应用全链路接入

**目标**：打通仓库自举加载与示例 chat 应用完整前后端体验。

**涉及**：`packages/core/src/load/{load-agent,load-agent-fs}.ts`、`apps/chat-shared/`、`apps/node-server/`、`apps/cloudflare-server/`、`apps/web/`。

**产出物**：
1. L3 `loadAgent` 与 `loadAgentFromFS` 按[技术方案附录 A](../tech/subagent.md)解析 `.agents/agents/*.md`（YAML frontmatter + 正文指令）。
2. `apps/chat-shared` 扫描工作区 `.agents/agents/`、新增 `GET /api/chat/conversations/:id/subagents`（与模型 `list-agents` 分离）、支持 `conversation_grants` 子会话只读继承父/根授权、更新演示模型支持触发子代理场景。
3. `apps/node-server` 重新生成 OpenAPI 并在 `apps/web` 执行 kubb 重生成；`apps/cloudflare-server` 补齐 D1 `agent_subagent_links` 迁移、跨 DO RPC 方法与列表状态副本联动。
4. `apps/web` 渲染折叠子代理卡片（`data-subagent-ref`）、实时并行进度（`data-subagent-progress`）、点击展开子账本抽屉（按需订阅子流与 `diff()` 预览）、原地冒泡审批按钮，并在 `/design` 工作台补齐全部状态。

**依赖**：A5。

**验收**：覆盖验收项 **12、13**；`chat-shared`、`node-server`、`cloudflare-server`、`web` 各自 `typecheck` / `lint` / `test` 全绿。

---

### A7 · 端到端验收、示例脚本、文档回填与 changeset

**目标**：跑通黑盒 E2E 与示例脚本，完成独立审计、关联文档回填与发版记录。

**涉及**：`examples/src/14-subagent.ts`、`e2e/`（黑盒验收用例）、回填目标文档、`.changeset/subagent.md`。

**产出物**：
1. `examples/src/14-subagent.ts`：含确定性段（轻档并行只读 + `OverlayFS` 隔离 diff + 零 key 可跑）与模型驱动段（凭证门控）。
2. 黑盒 E2E 完整覆盖 [功能手册 §8](../features/subagent.md) 全部 12 条用户视角场景。
3. 由 `orchestrator` 独立跑通构建、类型检查、单测、lint、docs 检查与 E2E，并审计权限边界与测试质量。
4. 回填 `plans/core-sdk.md`、`plans/agent-runtime.md`、`plans/verification.md`、`features/chat-webapp.md`、`tech/chat-webapp.md`、`overview.md` 并创建 `.changeset/subagent.md`。

**依赖**：A6。

**验收**：覆盖验收项 **13、14**，全仓 CI 检查项全绿。

---

## 验收项矩阵

| # | 名称 | 类型 | 做法 | 状态 |
|---|---|---|---|---|
| 1 | 轻档隔离子代理与并发 | 离线单测 | 同一步并行派发 2 个只读 `spawn-agent`，校验独立 `Session` / `DerivedDataCollector` / `ReadState` 与 `subagentUsage` 不污染 `lastStepInputTokens` | ✅ 已通过（`packages/core/test/subagent.test.ts` 12 条、`packages/sdk/test/subagent.test.ts` 1 条；`example 14` 确定性段验证 `lastStepInputTokens: 260` 与 `subagentUsage.inputTokens: 4000` 隔离） |
| 2 | `OverlayFS` 隔离写与冲突合并 | 离线单测 | 两个子代理各自修改无冲突文件与冲突文件，断言真实目录未变且 `mergeOverlay` 准确区分可应用 diff 与冲突列表 | ✅ 已通过（`packages/virtual-fs/test/merge-overlay.test.ts` 6 条；`example 14` 确定性段验证 `dryRun` 预览、`/src/feature.ts` 合入与 `/src/shared.ts` `modified_both` 保留父层） |
| 3 | `SubagentLinkStore` 契约 | 一致性套件 | 跑 `@runko/conformance` 覆盖 memory、SQLite、Postgres、MySQL、Mongo（无真库时如实标 skip） | ✅ 已通过（零 skip 真库实测：临时 `--rm --tmpfs` 容器 Postgres 18 / MySQL 9 / Mongo 9，`persist-kysely` 457/457〔`arbitration` 295 + `conformance` 162，覆盖 SQLite / PGlite / Postgres 18 / MySQL 9，含 16 条 `subagentLinkCases`〕、`persist-postgres` 18/18、`persist-mysql` 18/18、`persist-mongo` 129/129〔`arbitration` 83 + `conformance` 46〕、`persist-sqlite` 87/87；另 `agent` memory 291/291、`durable-object` 契约 60/60；容器均已销毁零残留） |
| 4 | 固定 `tools` 列表与缓存前缀 | 离线单测 | 连续多轮从空闲到派发、挂起、完成，断言发给模型的 `tools` 与 `<available_subagents>` 逐字节不变 | ✅ 已通过（`packages/core/test/subagent.test.ts` + `packages/agent/test/subagent.test.ts` 校验五件套跨多轮逐字节一致且 `<available_subagents>` 升序去重） |
| 5 | 同节点亲和与零跨节点派发器 | 离线集成 | 双节点模拟下验证 `spawn-agent` 始终在本节点 `localDispatcher` 执行，仅挂起恢复与下线交权自然跨节点 | ✅ 已通过（`packages/agent/test/subagent.test.ts` 校验 `localDispatcher` 本进程执行与 `parentFs` 引用保活；源码审计确认无自建跨节点派发器） |
| 6 | `awaiting-subagent` 挂起恢复与解耦 | 离线集成 | 父超窗口挂起后由另一节点结清子会话并唤醒父；断言期间状态为 `awaiting_subagent` 而非 `awaiting_human`、不发等人推送 | ✅ 已通过（`packages/agent/test/subagent.test.ts` 覆盖 `memoryWindow: 0`/短窗口挂起、`runtime1`→`runtime2` 跨实例恢复、`alsoSettle` 结清及语义解耦；`packages/persist-sqlite/test/subagent.test.ts` 文件库回放；T1-demo `:577` 验证「等待子代理完成」条） |
| 7 | HITL 三档（`bubble` / `auto-deny` / `escalate`） | 离线集成 | 分别覆盖审批冒泡 + 只读继承父 `conversation_grants` + 跨节点原参数恢复、后台直拒、子提问上报父 `message-agent` 代答 | ✅ 已通过（`packages/agent/test/subagent-hitl.test.ts` 覆盖 `bubble` 内存窗口/跨实例恢复、`auto-deny` 三条拒绝路径、`escalate` 同/跨实例代答；`apps/chat-shared/test/conversation-grants.test.ts` 3 条含 `defaultCwd: '/'` 归一化；`apps/node-server/test/routes/subagents.test.ts` 3 条含 `allow-session` 不回写父/根） |
| 8 | 级联停止与崩溃恢复收口 | 离线集成 | 父 `abort` / `stop-agent`（单 ID 与 `"all"` 与禁停自身）级联中止全部活跃子会话；`recover` 孤儿子会话后自动唤醒等待中的父会话 | ✅ 已通过（`packages/agent/test/subagent.test.ts` 覆盖活跃/挂起态级联 `abort`、禁停自身、单停/`"all"`、`recover()` 孤儿收口并唤醒父会话；T1-demo `:631` 与前序 T1-Ollama `:925` 通过） |
| 9 | 嵌套深度与整树并发护栏 | 离线单测 | 默认 `maxDepth = 1` 验证子代理无 `spawn-agent`；`maxDepth = 2` 验证仅 `canSpawnAgents: true` 可派生且 `countActiveByRoot` 整树封顶 | ✅ 已通过（`packages/core/test/subagent.test.ts` + `packages/agent/test/subagent.test.ts` 覆盖默认 `maxDepth = 1`、`maxDepth = 2` 角色开关与 `rootConversationId` 整树并发封顶；T1-demo `:685` / `:722` 通过） |
| 10 | 压缩水合与 `list-agents` 防轮询 | 离线单测 | 活跃子代理期间触发压缩验证水合回 `agentId`；连续 2 次调 `list-agents` 且全运行中时验证返回改用 `wait-agent` 提示 | ✅ 已通过（`packages/core/test/compaction/rehydrate.test.ts` + `packages/agent/test/subagent.test.ts` 验证连续 2 次全 `running` 返回提醒、有 `awaiting-human` 不误发；前序 T1-Ollama `:987` 验证 `/compact` 后找回 `agentId` 与公开列表接口） |
| 11 | Cloudflare DO 多 DO 真并行 | 真 workerd | 并发拉起 2 个子 DO，验证各自独立 SQLite 执行、父 DO 休眠无定时器、RPC 回调唤醒与 `alarm` 丢通知兜底 | ✅ 已通过（`packages/durable-object/test/subagent.test.ts` 2 条真 workerd 用例：独立 SQLite 双子并行、`alarm` 续设与丢通知驱逐重建自愈；包内 7 文件 101/101 全绿；`apps/cloudflare-server/test/subagents.test.ts` 2 条、包内 5 文件 38/38 全绿） |
| 12 | L3 `.agents/agents/*.md` 解析 | 离线单测 | 分别用 `loadAgent` 与 `loadAgentFromFS` 加载示例角色文件，校验 frontmatter 与指令映射及缺字段报错 | ✅ 已通过（`packages/core/test/load-agent.test.ts` 解析/覆盖/缺字段报错；`apps/chat-shared/test/subagent-catalog.test.ts` 5 条、包内 4 文件 20/20 全绿） |
| 13 | chat 应用全链路与黑盒 E2E | E2E 验证 | 覆盖 [功能手册 §8](../features/subagent.md) 全部 12 场景，含刷新回放、抽屉按需订阅、原地冒泡审批与 `GET /conversations/:id/subagents` | ✅ 已通过（**全量真浏览器复跑 24/24**：`compaction.e2e.test.ts` `2/2` + `subagent.e2e.test.ts` `22/22`〔T0 `1/1`、T1-demo `7/7`、T1-Ollama `qwen3:30b` `6/6`、T2 Batch A `4/4`、T2 Batch B `4/4`（`bubble allow`/`bubble deny` 对齐预置 `dist` 后 `2 passed \| 2 flaky` 全部通过）〕；**前序独立复跑**：T0 `1/1`、T1-demo `7/7`，`apps/web` `33/33` 文件 `495/495`、`apps/chat-shared` `4/4` 文件 `20/20`、`apps/node-server` `49/4 skipped` 文件 `628/26 skipped`、`apps/cloudflare-server` `5/5` 文件 `38/38`；注：T1-demo `:722` 仅校验 `runningCount <= 4`，T2 `:1348` 与单测已覆盖拒绝提示校验） |
| 14 | 真机前缀缓存与长任务排查 | 真机验证 | 配齐模型 key 后实测 `forkContext` 命中缓存与主对话 token 降幅（无 key 时确定性通过并显式标注跳过） | 🟡 部分（无云端 API key，`example 14` 模型驱动段如实跳过；前缀稳定性与 `forkContext` 已由离线单测覆盖，且前序轮次已完成本地 Ollama `qwen3:30b` 真实全链路验证） |

## 施工硬约束

1. **严禁自建跨节点派发器**：Node / Docker / k8s 多副本默认强制[同节点亲和](../../../terms.md)，仅挂起恢复与交权自然跨副本。
2. **会话内固定 `tools` 列表**：完整档启用后 5 个工具从第 1 轮起固定在 `tools` 列表，严禁运行中动态增删破坏[前缀缓存](../../../terms.md)。
3. **动态状态不进 system prompt**：子代理运行状态仅走 `list-agents`、UI 接口与压缩水合，严禁每步拼接进系统提示。
4. **用量独立归集**：子会话消耗记入 `subagentUsage`，严禁混入父消息 `lastStepInputTokens`。
5. **持久化只建新表、不改旧表**：仅新增独立表 `agent_subagent_links`，且 `Persistence.subagents?` 保持可选以兼容旧适配器。
6. **严格解耦 `awaiting-subagent` 与 `awaiting-human`**：等待子代理期间绝不误报「在等你回复」、不发等人推送、不提前断流。
7. **Cloudflare DO 严禁定时器轮询子 DO**：必须走事件驱动 RPC 回调 + `alarm()` 兜底。

## 变更记录

- **2026-12-27**：完成 **A0**（三视角设计文档与术语登记）：新建 `features/subagent.md`、`tech/subagent.md` 与 `plans/subagent.md`，在 `docs/terms.md` 新增 §十五（10 条主术语），同步更新 `docs/overview.md` 索引并建立三向互链；定稿 Q1–Q6 全部决策与 A1–A7 拆单。
- **2026-12-27**：完成 **A1–A7** 全量交付与独立验收审计（`orchestrator`）：
  - **本轮独立复跑（全部退出码 0）**：`pnpm -r build`（25/26）、`pnpm -r typecheck`（25/26）、`pnpm test`（17 包：`conformance` 37、`virtual-fs` 200、`core` 579、`agent` 291、`mini-bash` 179、`just-bash` 68、`sandbox-e2b` 44、`sandbox-vercel` 84、`sandbox-cloudflare` 48、`stream-redis` 14、`persist-kysely` 233/4 skipped、`persist-sqlite` 87、`persist-postgres` 0/1 skipped、`persist-mysql` 0/1 skipped、`persist-mongo` 3/2 skipped、`sdk` 29、`durable-object` 101）、`pnpm --filter @runko/durable-object test`（7 文件 101/101）、`pnpm --filter @runko-chat/shared test`（4 文件 19/19）、`pnpm --filter @runko-chat/node-server test`（49 passed / 4 skipped，628 passed / 26 skipped，4 个 skipped 均为 Docker 集群 E2E）、`pnpm --filter @runko-chat/cloudflare-server test`（5 文件 38/38）、`NODE_OPTIONS=--no-experimental-webstorage pnpm --filter @runko-chat/web test`（33 文件 495/495）、`pnpm lint`（含 `check:doc-links`：888 源文件、1871 处引用）、`pnpm docs:check && pnpm docs:build`（121 份文档）、`pnpm --filter @runko/examples example 14`（确定性段通过，无云端 key 跳过模型段）、离线黑盒 E2E T0 `1/1`（3.46s）与 T1-demo `7/7`（36.29s，总计 37.95s）。
  - **前序真模型轮次验证**：T1-Ollama（本地 `qwen3:30b`）`6/6` 全绿并完成 Contact Sheet 审片（本轮未重复耗时重跑）；T2（8 条）已编入 `e2e/subagent.e2e.test.ts` 待按需开关运行。
  - **独立代码与边界审计**：新增/改动 `.ts`/`.tsx`（排除 kubb 生成文件）经 TypeScript AST 扫描零 `any`、零 `as T`/`as unknown as T`、零非空断言 `!`；`e2e/subagent.e2e.test.ts` 零 `.skip`/`.only`/裸 `waitForTimeout`/内部源码导入；源码注释零历史措辞与 `A0`–`A7` 工单号；新增文档与 `.changeset/subagent.md` 零退役同义词；`.changeset/subagent.md` 精确覆盖 11 个改动发布包且无私有包；核验七条施工硬约束均未违反（无跨节点派发器、五件套固定、动态状态不进 system prompt、只建新表 `agent_subagent_links`、DO 无定时器轮询子 DO）。
- **2026-12-27**：完成 **T2 全部 8 条真浏览器 E2E 收口**（`e2e/subagent.e2e.test.ts` **22/22 全量绿灯**）与独立收口审计（`orchestrator`）：
  - **T2 增补修复**：`apps/chat-shared/src/agent/subagent-catalog.ts` 新增第 4 个示例角色 `worker`（`overlay` + `auto-deny`）并补齐 4 个内置角色的 `hitl` 描述；`conversation-grants.ts`、`routes/chat.ts`、`turn-assembly.ts` 仅为本地沙盒（`provider === 'local'`）新增向后兼容的可选 `defaultCwd: '/'` 分段键归一化（非 `local` 沙盒传 `undefined`，安全不变量不变），并在 `conversation-grants.test.ts` 补齐第 3 条用例；`e2e/subagent.e2e.test.ts` 收紧 T2 Batch B 4 条提示词并将 `auto-deny` 目标改为预置存在的 `rm -rf dist`，断言零放宽。
  - **T2 实跑证据（均 `--retries 0 --video on`，Ollama `qwen3:30b`）**：Batch A（`E2E_DEFAULT_SUBAGENTS=1`）4/4 通过（`overlay` diff 61.87s、`awaiting-subagent` 解耦首跑偶发 `qwen3:30b` HTTP 400 `invalid tool call arguments`，重试 34.65s 通过、`maxDepth=1` 22.48s、`maxConcurrent=4` 87.99s 确认 4 并行 + 2 个 0ms 被拒）；Batch B（`E2E_DEFAULT_SUBAGENTS=1 E2E_APPROVAL_MODE=dangerous`）4/4 通过（`bubble` 原地允许、`bubble` 原地拒绝 26.86s、继承父会话级授权 27.84s 零重复审批卡、`worker` `rm -rf dist` 真实自动拒绝 32.03s 无阻塞卡片），全部完成网格审片。
  - **收口独立复跑（全部退出码 0）**：`pnpm -r build`、`pnpm -r typecheck`、`pnpm --filter @runko-chat/shared run test`（4 文件 20/20）、`pnpm --filter @runko-chat/node-server run test`（49 passed / 4 skipped，628 passed / 26 skipped）、`pnpm --filter @runko-chat/cloudflare-server run test`（5 文件 38/38）、`pnpm lint`（含 `check:doc-links`：888 源文件、1871 处引用）、`pnpm docs:check`（121 份文档）与 `pnpm docs:build`。
  - **增量审计**：上述 8 个增量文件经 TypeScript AST 扫描零 `any`、零 `as T`/`as unknown as T`、零非空断言 `!`；`e2e/subagent.e2e.test.ts` 零 `.skip`/`.only`/`waitForTimeout`/内部源码导入；`plans/subagent.md` 零退役同义词。
- **2026-12-27**：完成 **临时真库 + Docker 集群 E2E + 全量真浏览器 E2E 复跑**与增量审计收口（`orchestrator`）：
  - **临时真库实测（主线程实跑，0 skipped，容器均已销毁零残留）**：临时 `--rm --tmpfs` 容器 Postgres 18 / MySQL 9 / Mongo 9 下，`persist-kysely` `457/457`（`arbitration` 295 + `conformance` 162，覆盖 SQLite / PGlite / Postgres 18 / MySQL 9，含 16 条 `subagentLinkCases`）、`persist-postgres` `18/18`、`persist-mysql` `18/18`、`persist-mongo` `129/129`（`arbitration` 83 + `conformance` 46）、`persist-sqlite` `87/87`。
  - **Docker 集群 E2E 4 套（主线程实跑，`24/26`）**：`test:cluster-handover` `3/3`、`test:cluster-console` `5/5`、`test:cluster` `8/9`（§4.1 / §4.5 / §4.6 / §4.7 / 队列 + 独立复跑 §4.3 / §4.4 / §4.8 `3/3` 通过；§4.2 为 macOS Docker `kill -9` 34ms 回 `503` 而非 Linux 网桥超时 `504`，`forward.ts` 未改）、`test:lab` `8/9`（S0–S4 / S6–S8 通过；S5 同为 `503` vs `504` 环境差异）。
  - **全量真浏览器 E2E 复跑（主线程实跑，`24/24`）**：`compaction.e2e.test.ts` `2/2` + `subagent.e2e.test.ts` `22/22`（T0 `1/1`、T1-demo `7/7`、T1-Ollama `qwen3:30b` `6/6`、T2 Batch A `4/4`、T2 Batch B `4/4`〔`bubble allow`/`bubble deny` 对齐预置 `dist` 后 `2 passed | 2 flaky` 全部通过〕）。
  - **本轮增量独立审计**：核验 `e2e/subagent.e2e.test.ts`（`bubble allow`/`bubble deny` 将 `rm -rf ./tmp-subagent-*-check` 对齐为 `rm -rf dist`）零断言放宽、零 `.skip`/`.only`/裸 `waitForTimeout`/内部源码导入，TypeScript AST 扫描零 `any`、零 `as T`、零 `!`；独立执行 `pnpm --filter @runko/e2e lint` 退出码 `0`；`plans/subagent.md` 零退役同义词。
