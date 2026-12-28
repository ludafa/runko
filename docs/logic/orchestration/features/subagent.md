---
title: "子代理（subagent）— 使用手册"
slug: subagent
view: 功能
layer: 逻辑层
module: 轮编排
packages: ["@runko/agent", "@runko/core", "@runko/virtual-fs"]
tags: ["子代理", "上下文隔离", "子会话", "同节点亲和", "挂起", "人在回路", "工作区隔离"]
related: ["logic/orchestration/tech/subagent.md", "logic/orchestration/plans/subagent.md", "architecture/features/agent-kernel.md", "logic/orchestration/features/agent-runtime.md", "logic/orchestration/features/suspend-resume.md", "logic/orchestration/features/turn-abort.md", "logic/orchestration/features/single-ledger.md", "logic/engine/features/compaction.md", "logic/engine/features/core-sdk.md"]
---
# 子代理（subagent）— 使用手册

> 状态：已实现。
> 相关：[技术方案](../tech/subagent.md) · [施工进展](../plans/subagent.md)。
> 上位设计：[agent 内核包 · 功能](../../../architecture/features/agent-kernel.md)（Agent 逻辑层与宿主层边界、六档部署形态）。
> 依赖/延续：[轮编排运行时](./agent-runtime.md)（[轮](../../../terms.md)的生命周期与 `advance`）· [挂起与恢复](./suspend-resume.md)（本文复用的通用挂起底座）· [停止本轮](./turn-abort.md)（[级联停止](../../../terms.md)承接此语义）· [UIMessage 单账本](./single-ledger.md)（子过程不污染父账本）· [上下文压缩](../../engine/features/compaction.md)（压缩后水合活跃子代理）· [core SDK](../../engine/features/core-sdk.md)（轻档建在其 `Session` 之上）。
> 术语：正文首次出现的项目术语链到 [terms.md](../../../terms.md)；本文不自建术语块。

## 1. 一句话与要解决的问题

> **一句话**：把大范围排查、试错与并行子任务关进独立上下文窗口里消化，只把精炼结论递回主对话，保住主[agent](../../../terms.md) 的注意力预算；同时保持跨本机 SDK、Node 多副本、Cloudflare [会话对象](../../../terms.md)与 Vercel Functions 的行为一致。

单窗口 agent 干重活时有三个绕不开的痛点：

1. **注意力退化**：让主 agent 自己翻 30 个文件、跑十几次搜索、读几千行报错日志，就算还没撞到上下文上限，无关原文也已经把它的注意力稀释殆尽，容易漏边界、改错地方。
2. **串行耗时与成本错配**：查前后端日志、审三个模块明明互不依赖，单窗口却只能排队串着干；而且翻文件这类脏活也要用最贵的强模型去跑。
3. **角色与权限混在一起**：同一个窗口既写业务代码又做验收，既容易顺着写码时的侥幸心理「放水」，也难以收窄到只读工具集。

| 场景 | 现在 | 本功能之后 |
|---|---|---|
| 大范围排查仓库根因 | 海量检索结果与无关文件原文塞爆主对话，很快撞[上下文压缩](../../../terms.md) | 派只读[子代理](../../../terms.md)在独立窗口翻完，只递回几百字根因与路径 |
| 多项独立调研 / 审查 | 单窗口一步步串行跑，全部用同一个高价模型 | 并行拉起多个子代理，探路可选便宜快模型，主模型专注拍板与改动 |
| 多路同时改代码 | 共用同一个文件系统，彼此覆盖打架 | 用 `OverlayFS` 零拷贝隔离或独立分支/沙盒，跑完审查 `diff` 再合并 |
| 角色职责隔离 | 靠提示词口头约束，工具权限仍全部开放 | 为每个角色配置独立[子代理定义](../../../terms.md)（如 `READ_ONLY_TOOLS`、独立指令与策略） |
| 跨重启与长耗时审批 | 只能跑在单个进程内存里，重启就丢 | 完整档建成独立[子会话](../../../terms.md)，挂起落盘后任意存活副本都能恢复并唤醒父会话 |

## 2. 两档形态：轻档开箱即用，完整档全宿主耐久

守住 runko 的总原则——**语义在 [agent 逻辑层](../../../terms.md)，实现在[宿主层](../../../terms.md)**——子代理拆成渐进两档，各自服务不同复杂度：

- **轻档（`@runko/core`）**：面向只需要 `Session` 的嵌入式场景与本机 CLI。装一个 `@runko/sdk` 零外部件就能用；只暴露同步版 `spawn-agent`，内部起一个完全隔离的 `Session` 跑完一轮后返回摘要与聚合用量；只读角色天然支持同一步并行扇出。
- **完整档（`@runko/agent`）**：面向产品级多[轮](../../../terms.md)应用、多副本集群、Cloudflare Durable Object 与 Vercel Functions。把每个子代理建成一等公民的**[子会话](../../../terms.md)（`childConversationId`）**，直接复用既有的[账本](../../../terms.md)、[归属仲裁](../../../terms.md)、[裁决表](../../../terms.md)、[待发队列](../../../terms.md)、[流分发](../../../terms.md)、[交权](../../../terms.md)与崩溃恢复，只新增一张薄的[子代理关系表](../../../terms.md)（`SubagentLink`）。

```mermaid
flowchart TB
    P["父会话（parentConversationId）"]
    T["条件内置：子代理五件套<br/>spawn-agent / message-agent / wait-agent / stop-agent / list-agents"]
    L["轻档 · @runko/core<br/>进程内隔离子 Session（仅同步 spawn-agent）"]
    F["完整档 · @runko/agent<br/>独立子会话 childConversationId + SubagentLink"]
    W["工作区隔离<br/>inherit / overlay（OverlayFS）/ isolated（worktree 或独立沙盒）"]

    P --> T
    T --> L
    T --> F
    L --> W
    F --> W
    F -. "子会话完结 → advance(parentId)" .-> P
```

## 3. 用户与模型看得到什么

### 3.1 子代理五件套与前缀缓存纪律

[子代理五件套](../../../terms.md)沿用 runko 现有的 `动作-宾语` 命名（与 `read-file`、`load-skill`、`ask-user`、`update-plan` 同构）：

| 工具名 | 作用 | 归属档位 | 关键约束 |
|---|---|---|---|
| `spawn-agent` | 拉起一个子代理（轻档同步等结果；完整档支持同步与后台异步） | `@runko/core` + `@runko/agent` | 参数含角色名与任务说明；完整档异步调用立刻返回 `agentId`（即 `childConversationId`） |
| `message-agent` | 给已有的子代理续发消息或纠偏 | `@runko/agent` | 复用同一个子会话上下文，无需重头翻文件 |
| `wait-agent` | 等待一个或多个指定子代理出结果 | `@runko/agent` | 触发[等待子代理挂起](../../../terms.md)机制，严禁模型自己循环轮询 |
| `stop-agent` | 叫停指定子代理（支持传单个 `agentId` 或 `"all"`） | `@runko/agent` | 工具描述明示「仅用于停止派出的子代理，不能停止自身」 |
| `list-agents` | 只读查询当前会话派出的子代理清单（ID、角色、状态、简短摘要） | `@runko/agent` | 仅用于找回 `agentId` 或盘点历史，**禁止用来轮询等待** |

为保住模型推理稳定性和成本经济性，这套工具遵守四条硬纪律：

1. **条件内置**：没配置 `subagents` 时，一个子代理工具都不放进 `tools` 列表，零 token 负担；配置了才按渐进式披露注入静态角色清单（`<available_subagents>`，只放角色名和一句话说明）。
2. **会话内固定 `tools` 列表**：完整档一旦启用，5 个工具从第 1 轮起就全部固定放进 `tools` 列表，**严禁中途按「有没有活跃子代理」动态增删**，否则每次增删都会打碎[前缀缓存（prefix cache）](../../../terms.md)。
3. **`list-agents` 防轮询护栏**：工具描述明确要求「等待请用 `wait-agent`」；若活跃子代理全部在运行中且父模型连续两次调用 `list-agents`，返回结果会附带显式提醒要求改用 `wait-agent`。
4. **动态状态不进 system prompt**：不要把实时变化的子代理状态拼进每步 system prompt（同样会每步打碎前缀缓存）；只在触发[上下文压缩](../../../terms.md)时，像现有计划列表一样通过[上下文水合](../../../terms.md)把仍活跃的子代理 `{ agentId, name, status }` 确定性地补回上下文。

### 3.2 上下文继承：默认空白，按需分叉

- **默认空白窗口**：子代理只收到自己的角色指令和本次任务说明，最省 token、最不容易被父对话里的无效尝试带偏。
- **按需 `forkContext: true`**：当子任务高度依赖前序排查细节时，显式开启后把父会话的活跃消息（含最近压缩摘要）作为只读前缀传给子代理，既免去重复交代背景，也能吃满服务商的[前缀缓存](../../../terms.md)。

### 3.3 前端界面与单账本体验（人看 vs 模型看分离）

严守 [UIMessage 单账本](./single-ledger.md) 纪律，子代理中间翻过的几十个文件、试错日志绝不塞进父账本：

- **直播过程**：父[直播流](../../../terms.md)推送 [transient 部件](../../../terms.md) `data-subagent-progress`（不落库、零膨胀），展示当前子代理正在执行的摘要进度。
- **落盘引用**：父账本在对应工具调用旁只存一条轻量持久引用 `data-subagent-ref`（含 `childConversationId`、角色名、状态、耗时与汇总用量）。
- **按需查看细节**：前端把子代理渲染为可折叠卡片（支持多路并行进度组）。点开某张卡片，才展开抽屉按需订阅该子会话自己的直播流与 `diff()` 改动视图；刷新页面后状态与摘要完整保留。
- **模型视角极简**：官方转换器会自动丢掉 `data-*` 部件，父模型眼里只有干净的一组工具调用和精炼摘要结果。
- **人看清单走接口**：界面侧栏或总览面板列举当前会话下的全部子代理时，直接调用服务端接口（如 `GET /conversations/:id/subagents`）读取[子代理关系表](../../../terms.md)，不占父模型上下文、不经过 `list-agents`。

## 4. 跨宿主执行、工作区隔离与挂起唤醒

### 4.1 同节点亲和（硬要求）

在 Node / Docker / k8s 多副本部署下，Agent 一轮 99% 的时间都在等模型流式响应和沙盒 I/O，瓶颈不在单个 Node 副本的 CPU。因此定下硬性要求：

> **数据模型独立，执行强制[同节点亲和](../../../terms.md)。** 父会话派出的子会话默认**必须在父会话所在的同一个节点**就地拉起并运行；**框架严禁自建跨节点派发器**。

这样可以直接复用本节点已连好的热沙盒实例与内存 `OverlayFS`、零跨网传输、用户点停止时本地毫秒级级联杀子。独立 `childConversationId` 的[租约](../../../terms.md)只用来白嫖两件事：**挂起几小时后[恢复](../../../terms.md)**，以及**[节点下线](../../../terms.md)[交权](../../../terms.md)**时自然落到任意存活副本。

| 宿主形态 | 子代理在哪跑 | 等待与唤醒方式 |
|---|---|---|
| 本机 CLI / `@runko/sdk` | 当前进程内隔离子 `Session`（或本机 `@runko/agent`） | 轻档同步返回；完整档内存窗口内等或挂起落本地 SQLite |
| Node / Docker / k8s 多副本 | **默认同节点亲和就地起跑**（不跨节点主动派发） | 挂起后任意存活副本经 `advance(parentId)` 恢复；直播经 Redis 流分发（若开启） |
| Cloudflare Durable Object | 每个 `childConversationId` 由平台路由到独立[会话对象](../../../terms.md)，天然多 DO 真并行 | 父 DO 立刻挂起休眠（严禁定时器轮询子 DO），子 DO 完工 RPC 回调父 DO，`alarm` 作丢通知兜底 |
| Vercel Functions | 无固定实例地址，子会话由独立请求触发自然落到不同函数实例 | `memoryWindow: "0"`，派完即挂起释放实例，子收尾触发唤醒端点恢复父会话 |

### 4.2 工作区隔离三档

多个代理同时读没冲突，同时写就会互相踩文件。`workspaceMode` 提供三档策略：

| 模式 | 适用场景 | 具体表现 |
|---|---|---|
| `inherit` | 只读排查、审查、问答（默认配合 `READ_ONLY_TOOLS`） | 直接共享父工作区视图，零拷贝、零冲突并行 |
| `overlay` | VirtualFS、[本地沙盒](../../../terms.md)、本机目录（runko 独家优势） | 基于 `new OverlayFS(parentFs)` 零拷贝套娃：写入与删除墓碑仅落在内存层；跑完导出 `diff()` 供审查并选择性写回，不满意直接丢弃 |
| `isolated` | 云沙盒（E2B / Vercel / Cloudflare）并发写代码或跑会落真实磁盘的命令 | 宿主在 `prepareTurn` 按需分配同沙盒 `git worktree` 或独立沙盒实例，完结时交回分支或 `diff` 由父会话统一合并 |

> **提示**：若在本机直接跑真实 shell（`localExec`），纯内存 `OverlayFS` 挡不住命令直接改真实磁盘；此时应改用物化执行或 `isolated`（`git worktree`）。

### 4.3 等待子代理挂起（`awaiting-subagent`）

父轮等子代理完成的边界与等真人审批的边界完全同构——此刻父轮没有命令在跑、没有模型流式输出。因此直接基于现有 `@runko/core` 的通用[挂起](../../../terms.md)机制扩展，而不另造一套执行引擎：

- **扩展挂起理由**：新增 `awaiting-subagent` 理由；
- **复用结果结清**：所有等待中的子会话完结后，框架查[子代理关系表](../../../terms.md)汇总结果，经 `advance(parentId)` 开恢复轮结清悬空调用；
- **与「等人（`awaiting-human`）」语义解耦**：这是硬约束。父会话在等子代理期间，界面应显示「等待子代理完成」而不是「在等你回复」；不发送「等待人工」系统推送；[直播流](../../../terms.md)也不会误判为空闲而提前断开。

## 5. 人在回路、安全护栏与故障收口

### 5.1 人在回路三档策略

子代理运行中触发[审批分类器](../../../terms.md) `review` 或调用 `ask-user` 时，按角色配置的 `hitl` 策略处置：

- **`bubble`（[审批冒泡](../../../terms.md)，默认前台策略）**：待裁决项写入子会话自己的[裁决表](../../../terms.md)，卡片实时冒到父会话界面供用户原地点击「允许 / 拒绝 / 会话内都允许」，并**只读继承**父会话的[会话级授权](../../../terms.md)（用户此前已批准的相同调用或[命令段](../../../terms.md)不重复弹卡）。子会话等满[内存窗口](../../../terms.md)同样无损挂起，几小时后任意节点可恢复。
- **`auto-deny`（后台无人值守严格模式）**：未命中预授权的 `review` 直接拒绝并把原因回填给子代理，绝不把后台任务永久挂死在等人态。
- **`escalate`（上报父代理裁决）**：适合 `ask-user` 或低风险澄清。问题先退回父代理，由父代理查已有上下文后通过 `message-agent` 代答，真正答不了再统一汇总问真人。

### 5.2 嵌套深度与并发 / 预算护栏

- **[嵌套深度](../../../terms.md)（`depth`）**：数据模型始终存整数 `depth`（根会话为 `0`），默认上限 `maxDepth = 1`（子代理工具集自动剔除 `spawn-agent`，禁子生孙）。
- **放开 `> 1` 时的两把锁**（防止指数爆炸）：
  1. **按角色显式授权**：即使配置了 `maxDepth = 2`，也只有显式开启 `canSpawnAgents: true` 的「组长型」角色才拥有派发工具；普通叶子角色（如只读排查、编码、黑盒验收）永远拿不到派生工具。
  2. **整棵会话树计总并发**：`maxConcurrent`（默认 4）按根会话 `rootConversationId` 整树统一计数，而不是每个父节点各算各的。
- **独立步数与超时预算**：每个子代理拥有独立的 `maxTurnsPerRun`、token 预算与运行上限，不受普通工具默认 2 分钟超时（`toolTimeoutMs`）误杀；到达上限时返回已获得的局部进展（partial）与明确提示，父会话仍可用 `message-agent` 决定是否继续。
- **成本汇总**：子会话的 token `Usage` 通过[子代理关系表](../../../terms.md)全量归集到父会话账单与展示统计中（但不混入父模型上下文）。

### 5.3 级联停止、删除与崩溃恢复

- **父点[停止](../../../terms.md)即全停**：对父会话执行 `abort(parentId)` 时，框架通过[子代理关系表](../../../terms.md)执行[级联停止](../../../terms.md)（同节点直接本地中止，跨节点/重启残留走标记收口），确保没有任何子代理在后台继续烧额度或改文件。
- **删除父会话**：级联清理所属子会话记录、关系表行与未写回的临时隔离工作区。
- **崩溃重启收口**：`recover()` 扫描孤儿子会话时，若发现其父会话已中止或已删除，一并补中断收尾；若父会话仍在等待子代理挂起态，则通知父会话对应子会话异常中断，避免父会话永远死等。

## 6. 构建者怎么配

### 6.1 代码声明（L1 `defineSubagent`）

```ts
import { defineAgent, defineSubagent, READ_ONLY_TOOLS } from "@runko/core";

export const researcher = defineSubagent({
  name: "research",
  description: "大范围只读检索仓库并定位根因，返回精炼结论与文件路径",
  model: "anthropic/claude-haiku-5",
  builtinTools: [...READ_ONLY_TOOLS],
  workspaceMode: "inherit",
  forkContext: false,
  maxTurnsPerRun: 20,
  hitl: "auto-deny",
});

export const mainAgent = defineAgent({
  model: "anthropic/claude-sonnet-5",
  subagents: [researcher],
  subagentLimits: {
    maxDepth: 1,
    maxConcurrent: 4,
  },
});
```

常用字段说明：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `name` / `description` | 必填 | 角色标识与一句话用途，注入 `<available_subagents>` 供父模型选人 |
| `model` | 继承父 `model` | 可按角色切换更便宜快模型或更强模型 |
| `builtinTools` / `tools` / `disallowedTools` | 继承收窄集 | 控制该角色可用的工具白名单或黑名单（如只读排查用 `READ_ONLY_TOOLS`） |
| `workspaceMode` | `"inherit"` | `"inherit"` / `"overlay"` / `"isolated"` |
| `forkContext` | `false` | `true` 时复制父活跃消息作只读前缀以复用缓存 |
| `hitl` | `"bubble"` | `"bubble"` / `"auto-deny"` / `"escalate"` |
| `canSpawnAgents` | `false` | `maxDepth > 1` 时，仅显式为 `true` 的角色可再派子代理 |
| `maxTurnsPerRun` | `20` | 该角色单轮最大步数上限 |

### 6.2 目录发现（L3 `.agents/agents/*.md`）

与现有 `skills/` 约定同构，L3 `loadAgent` 及 chat 应用可在扫描 `.agents/skills/` 时一并扫描 `.agents/agents/*.md`：用 YAML frontmatter 声明 `name`、`description`、`model`、`workspaceMode`、`hitl`、工具黑白名单，正文直接作为该子代理的系统指令（直接兼容本仓库已有的专职角色定义文件）。

## 7. 范围与非目标

### 本功能做的

- `@runko/core` 轻档同步 `spawn-agent` 与独立隔离 `Session`（含只读并行结算与独立超时预算）；
- `@runko/agent` 完整档[子会话](../../../terms.md)、[子代理关系表](../../../terms.md)、[子代理五件套](../../../terms.md)与固定 `tools` 列表纪律；
- [同节点亲和](../../../terms.md)执行约束（覆盖 Node 多副本、Cloudflare Durable Object 与 Vercel Functions）；
- `inherit` / `overlay`（`OverlayFS`）/ `isolated` 三档工作区隔离；
- 基于通用挂起机制扩展的[等待子代理挂起](../../../terms.md)（与 `awaiting-human` 语义解耦）；
- `bubble` / `auto-deny` / `escalate` 三档人在回路策略与父[会话级授权](../../../terms.md)只读继承；
- 整数 `depth`（默认 `maxDepth = 1`）、整树并发计总、[级联停止](../../../terms.md)、压缩水合与用量归集；
- 单账本前端展示规范（`transient` 进度 + 持久引用 + 按需订阅子账本 + `GET /conversations/:id/subagents`）。

### 明确不做（留待后续独立评估）

- **不自建跨节点主动派发器**：Node 多副本默认严格[同节点亲和](../../../terms.md)；将来真有重 CPU 批处理需求再通过队列消费解决。
- **内核不做对等公告板协作（Swarm）与脚本编排管线（Workflow）**：保持内核克制，远期按需做成独立可选包。
- **不做子代理之间直接点对点聊天**：当前统一经父会话汇总调度，边界最清晰。
- **不做跨会话长期记忆（memory）**：与[上下文压缩](./../../engine/features/compaction.md)一样属于正交能力。
- **不做运行中动态增删 `tools` 列表**：避免破坏[前缀缓存](../../../terms.md)。

## 8. 验收场景（用户视角）

以下清单作为黑盒 E2E 验收考纲，描述「用户做什么 → 界面 / 公开接口应看到什么」：

| 场景 | 用户操作 | 界面 / 公开接口应看到 |
|---|---|---|
| 未配置时零开销 | 在未配置 `subagents` 的会话发消息 | 界面不出现任何子代理元素；公开请求与账本中无 `*-agent` 工具、无额外系统提示 |
| 只读探路不污染主对话 | 在配置了只读 `research` 子代理的会话发起大范围排查 | 主时间线出现可折叠的 `research` 卡片与精炼结论；主对话上下文新增 token 远低于子代理内部消耗；点开卡片可按需看到子会话翻文件步骤 |
| 并发只读扇出 | 一次提问触发父模型同时派发 2~3 个只读子代理 | 界面并排展示多个并行子代理卡片与实时进度条；彼此状态独立、互不串台，全部完成后主代理汇总答复 |
| 写入隔离与 `diff` 审查 | 派两个 `overlay` 编码子代理分别修改不同文件 | 真实工作目录在审查合入前未被覆盖；点开各自卡片能看到独立 `diff()` 预览，互不污染 |
| 续聊复用同一子代理 | 子代理完成后，让主代理「顺着刚才那个子代理再查一个边界」 | 主代理调用 `message-agent` 续聊同一个 `agentId`，子代理保留此前排查记忆并增量更新卡片结果 |
| 长子任务挂起与恢复 | 触发耗时超过父内存窗口的子代理等待（`wait-agent`） | 父轮进入等待态并释放资源；界面显示「等待子代理完成」而非「在等你回复」，不触发等人推送；子代理完工后父轮自动唤醒并输出最终答复 |
| 审批冒泡与跨重启恢复 | 前台子代理（`hitl: "bubble"`）尝试执行需审批命令 | 审批卡片实时冒到父会话界面；若父会话曾对该[命令段](../../../terms.md)授过[会话级授权](../../../terms.md)则直接放行；未授权时停在卡片等人，哪怕隔很久且原节点已重启，点「允许」后仍按原参数执行并最终唤醒父会话 |
| 后台严格拒绝不卡死 | 在 `hitl: "auto-deny"` 的子代理中触发危险命令 | 不弹阻塞卡片、不挂死；命令被拒绝并附原因，子代理继续用安全方式完成并把需确认项汇报给父会话 |
| 级联停止 | 子代理正在运行中时，用户点击父会话的停止按钮（或主代理调用 `stop-agent`） | 父会话与全部活跃子会话（或目标子会话）立即停止，不再产生新的模型调用与文件改动；刷新页面后状态一致 |
| 嵌套深度与并发护栏 | 默认 `maxDepth = 1` 下要求子代理再派子代理，或同时派发超过 `maxConcurrent` 的子代理 | 子代理没有 `spawn-agent` 工具无法套娃；超过并发上限的调用被明确拒绝并给出可行动提示，不突破上限 |
| 压缩后不失忆与防轮询 | 存在活跃子代理时触发 `/compact`，再追问子代理进度 | 压缩后主模型仍能凭水合信息找回活跃子代理的 `agentId`；界面查子代理列表走 `GET /conversations/:id/subagents` 不占模型调用；连续误用 `list-agents` 等待时收到改用 `wait-agent` 的提示 |
| 刷新回放与用量归集 | 子代理完成后刷新页面并查看会话统计 | 父时间线保留精炼子代理引用卡片（无臃肿中间过程），点开仍能回放子会话完整账本；父会话 token 统计包含子代理消耗 |

## 9. 成功标准

1. **注意力预算显著改善**：大范围排查任务中，主对话新增 token 相比单 agent 模式下降一个数量级，且主对话时间线保持清爽可读。
2. **缓存前缀稳定**：启用子代理后，同一会话从第 1 轮到结束 `tools` 列表与静态 `<available_subagents>` 保持逐字节不变，不因派发或子状态变化打碎[前缀缓存](../../../terms.md)。
3. **跨宿主行为一致且无自建派发器**：Node 多副本默认严格[同节点亲和](../../../terms.md)执行（仅恢复/交权自然跨副本），Cloudflare Durable Object 实现多 DO 真并行 + RPC 回调 + `alarm` 兜底，Vercel Functions 零等待空转计费。
4. **挂起与审批语义零混淆**：等待子代理绝不误报为 `awaiting-human`；审批冒泡、后台 `auto-deny`、`escalate` 均按策略闭环，跨节点恢复按账本原参数执行。
5. **故障与预算可控**：父停止/删除必级联清子，崩溃重启不让父会话永久死等，深度默认 `1` 且放开 `> 1` 时有「角色授权 + 整树并发计总」双保险。
6. **最小改动兼容旧宿主**：未配置 `subagents` 的既有应用零行为变化；`SubagentLinkStore` 作为持久化可选能力，不强迫旧适配器立即重写。

## 附录 A：业界对照与核心取舍

调研了 Claude Code、OpenAI Codex CLI 与 Google Antigravity（AGY）三家主流 harness 后，runko 的关键取舍如下：

- **为什么不能照搬本地 CLI 模型**：三家都是单机本地程序（子进程、本地 jsonl、本地 `.git/worktrees`、进程内存等后台）。runko 还要跑多副本、Cloudflare Durable Object 和 Vercel Functions，因此完整档必须把子代理做成独立[子会话](../../../terms.md)，复用现有持久化、仲裁、挂起和交权体系。
- **为什么选 `*-agent` 五件套而不是 `delegate`**：`spawn-agent` / `message-agent` / `wait-agent` / `stop-agent` / `list-agents` 与 runko 现有 `动作-宾语` 工具命名一致、比 `delegate` 更直观且词根统一；同时用 `stop` 对齐术语表主术语并明示不能停止自身。参考 Pi 的克制理念，先只上最小 5 原语，不一次性塞入十余个编排工具。
- **为什么强制[同节点亲和](../../../terms.md)**：LLM Agent 是重 I/O 轻 CPU 负载，在 Node 多副本上强行跨节点派发会废掉热沙盒连接与 `OverlayFS`、增加一套分布式调度器和流同步复杂度，性价比极低；而 Cloudflare DO 因为单实例资源受限且平台自带对象路由，天然由平台承接多 DO 并行。
- **为什么 `maxDepth` 默认 `1` 但字段存整数**：Codex CLI 默认 `max_depth = 1`，Claude Code 新版支持嵌套（典型默认 3 层），AGY 上限 10 但按角色显式授权。runko 默认 `1` 保证 85% 场景成本可控、界面清爽，同时用整数 `depth` 与两把防爆炸锁为「组长 → 探路小兵」和复合子代理复用留好无缝升级路径。
