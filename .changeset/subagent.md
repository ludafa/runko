---
"@runko/core": minor
"@runko/sdk": minor
"@runko/virtual-fs": minor
"@runko/agent": minor
"@runko/persist-kysely": minor
"@runko/persist-sqlite": minor
"@runko/persist-postgres": minor
"@runko/persist-mysql": minor
"@runko/persist-mongo": minor
"@runko/conformance": minor
"@runko/durable-object": minor
---

新增子代理（subagent）全栈能力：

- **声明、轻档运行与上下文水合（`@runko/core`、`@runko/sdk`）**：新增 `defineSubagent`、`SubagentDefinition`、`buildAvailableSubagentsBlock` 与轻档同步 `spawn-agent` 工具；支持 `Tool.concurrentSafe` / `Tool.managedTimeout`、按调用隔离 `DerivedDataCollector`、`data-subagent-progress` / `data-subagent-ref` 部件与独立归集的 `subagentUsage`（不计入父 `lastStepInputTokens`）；支持压缩时通过 `listActiveSubagents` 完成上下文水合，以及 L3 目录发现加载 `.agents/agents/*.md`。`@runko/sdk` 同步装配隔离默认文件工具与 `OverlayFS` 子工作区。
- **工作区隔离三方合并（`@runko/virtual-fs`）**：新增 `captureBaseSnapshot` 与 `mergeOverlay`，支持 `OverlayFS` 零拷贝隔离后的无冲突 diff 应用、`dryRun` 预览与冲突列表返回，避免静默覆盖父层改动。
- **完整档子会话编排（`@runko/agent`）**：新增 `SubagentLink` / `SubagentLinkStore` 可选持久化契约、`PrepareTurnContext.subagent`、子代理五件套（`spawn-agent` / `message-agent` / `wait-agent` / `stop-agent` / `list-agents`）、固定 `tools` 列表与 `list-agents` 防轮询护栏；支持默认同节点亲和派发、`awaiting-subagent` / `awaiting-parent` 等待子代理挂起（与 `awaiting-human` 语义解耦）、级联停止、审批冒泡（`bubble`）/ `auto-deny` / `escalate` 三档策略与崩溃恢复收口。
- **持久化、契约套件与 Cloudflare DO（`@runko/persist-kysely`、`@runko/persist-sqlite`、`@runko/persist-postgres`、`@runko/persist-mysql`、`@runko/persist-mongo`、`@runko/conformance`、`@runko/durable-object`）**：SQL 侧新增独立 `agent_subagent_links` 表及索引，MongoDB 侧新增对应集合与索引实现 `SubagentLinkStore`；`@runko/conformance` 新增 16 条 `subagentLinkCases` 一致性用例；`@runko/durable-object` 支持注入 `subagents` 与 `subagentDispatcher` 并在 `alarm()` 中兜底唤醒等待已完结子代理的父会话。
