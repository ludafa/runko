# AGENTS.md

## 仓库拓扑

pnpm workspace 三组成员（见 [pnpm-workspace.yaml](./pnpm-workspace.yaml)）：`packages/*` 是对外发布的 `@runko/*` 包，`apps/*` 与 `examples` 是 `private: true` 的消费侧、不发布。各包的对外定位与 README 索引见 [docs/overview.md](./docs/overview.md)，这里只给改代码时要的**落点**与**依赖方向**。

### packages/\*（发布，changesets 管版本）

| 包                          | 落点                                                                         | runtime workspace 依赖      |
| --------------------------- | ---------------------------------------------------------------------------- | --------------------------- |
| `@runko/core`               | L0 接口 / L1 定义层 / L2 运行层 / AI SDK step runner / skills / 内置工具本体 | 无（peer `ai`）             |
| `@runko/agent`              | 轮编排运行时：一轮接一轮地跑（起/停/收尾、待发队列、人在回路、崩溃恢复）+ 四种宿主能力的接口与内置实现 | core, virtual-fs            |
| `@runko/virtual-fs`         | MemoryFS·OverlayFS·DirFS、mime 推断、diff/writeBack、文件工具八件套          | core                        |
| `@runko/mini-bash`          | RunkoExec 实现：纯 TS 只读解释器（零依赖极简档，随 sdk 装入）                | core                        |
| `@runko/just-bash`          | RunkoExec 实现：全语法档 bash（just-bash 适配器，不随 sdk 装入）             | core                        |
| `@runko/sandbox-e2b`        | RunkoFS & RunkoExec 适配 E2B（BYO 实例，provider SDK 仅类型依赖）            | core, virtual-fs            |
| `@runko/sandbox-vercel`     | 同上，适配 Vercel Sandbox                                                    | core, virtual-fs            |
| `@runko/sandbox-cloudflare` | 同上，适配 Cloudflare Sandbox（`.` fetch 客户端 + `./worker` 网关双入口）    | core, virtual-fs            |
| `@runko/persist-kysely`     | 持久化实现（核心）：吃一个 Kysely 实例；三方言差异收敛到五处（全在 `flavor.ts`） | agent, core（peer kysely）  |
| `@runko/persist-sqlite`     | 薄壳：吃 better-sqlite3 实例 → Kysely → 核心                                 | agent, persist-kysely       |
| `@runko/persist-postgres`   | 薄壳：吃 `pg.Pool`                                                           | agent, persist-kysely       |
| `@runko/persist-mysql`      | 薄壳：吃 mysql2 连接池                                                       | agent, persist-kysely       |
| `@runko/persist-mongo`      | **非** 薄壳：MongoDB 直接实现三个领域接口 + 租约版仲裁（Kysely 是 SQL，用不上） | agent, core（peer mongodb） |
| `@runko/stream-redis`       | 流分发实现：Redis 发布/订阅广播，多副本时直播流连哪个副本都能看（peer `redis`）  | agent, core                |
| `@runko/durable-object`     | 把 agent 运行时装进 Cloudflare Durable Object：对象 SQLite 的 Kysely 方言、起轮标记落 SQLite 的归属仲裁、直播帧跨 RPC 的字节流、定时唤醒（alarm）。测试在真 workerd 里跑（vitest-pool-workers），所以根 `vitest.config.ts` 排除了它 | agent, persist-kysely      |
| `@runko/conformance`        | 契约一致性套件：持久化 / 归属仲裁的用例数据（`{ name, run }`），**不依赖任何测试框架** | agent（普通依赖，代码只引它的类型）、core（dev） |
| `@runko/sdk`                | 主包门面：re-export core + virtual-fs + mini-bash，不放实现                  | core, virtual-fs, mini-bash |

**依赖方向单向**：`core` 是根，其余全部指向它。`agent` 建在 `core` 之上、**不依赖 `sdk`**——`sdk` 是门面包（re-export core + virtual-fs + mini-bash），让逻辑层反过来依赖门面会把依赖图从一棵树变成有回边；代价是 `agent` 自己写了一份与 sdk 同款的文件工具默认装配（`runtime/session-factory.ts`，改 sdk 的默认装配时要同步）。`core` 反向持有 `mini-bash`/`virtual-fs` 的是 **devDependencies**（自测用）——这条循环 devDep 正是「跨包类型解析指向 dist、必须先 `build` 再 `typecheck`」的原因，别改成 dependencies。

### apps/\* 、examples 与 docs（private，不发布）

| 成员                                   | 是什么                                                                               | workspace 依赖                                |
| -------------------------------------- | ------------------------------------------------------------------------------------ | --------------------------------------------- |
| `@runko-chat/shared`                   | chat 应用两个服务端的**共用层**：接口 schema、数据访问、提示词、审批规则、GitHub App、沙盒管理、Hono 路由（只依赖「会话后端」接口）。从 `dist` 导出，所以 `chat:server` / `cf:dev` 都先编译它 | agent, core, sdk, persist-kysely, just-bash, virtual-fs |
| `@runko-chat/node-server`              | chat 应用服务端 Node 版（**仓库唯一的 demo**）：会话后端的 Node 实现（运行时 + 转发 + 节点下线）、Kysely（SQLite / Postgres）、better-auth、集群控制台、推送；零配置可跑（演示模型 + 本地沙盒），可开多副本 | shared, agent, core, sdk, persist-kysely, sandbox-e2b, sandbox-vercel, stream-redis, just-bash, virtual-fs |
| `@runko-chat/cloudflare-server`        | 同一个 chat 应用的 Cloudflare 版：一个 Worker 装下前端、接口、D1、每个会话一个会话对象（Durable Object）、Cloudflare 沙盒。`cf:dev` 本地起、`cf:deploy` 部署；测试在真 workerd 里跑 | shared, durable-object, sandbox-cloudflare, agent, core, sdk, persist-kysely, just-bash, virtual-fs |
| `@runko-chat/web`                      | chat 应用前端：Vite + React + TanStack Router + ui-sdk + Tailwind           | core                                          |
| `@runko-chat/cloudflare-worker-server` | 双角色 Worker：进程内直连真实 CF Sandbox，同时对外提供 BYO 网关端点                  | sdk, sandbox-cloudflare                       |
| `@runko/examples`                      | 示例集（实验田），`pnpm example <编号>` 即跑；只有 typecheck，无 build/test          | sdk, just-bash, sandbox-e2b/vercel/cloudflare |
| `@runko/e2e`                           | 真浏览器黑盒 E2E 套件（`e2e-inc/e2e`）；只有 typecheck/lint，不随 `pnpm -r test` 跑，走 `pnpm test:e2e` / `test:e2e:video` | **无**——禁止导入内部源码 |
| `@runko/docs`                          | VitePress 设计文档站，**可独立部署**；有 build/typecheck，另有 `check`（front matter 体检） | **无**——它只把 markdown 编译成站点            |

`apps/*` 并入根 workspace，是因为它们要用 `workspace:*` 协议解析 `@runko/*`（独立子 workspace 解析不到）；`examples` 与 `docs` 不带 `/*`——它们的根目录自身就是那个成员。

**`docs` 独立成员意味着两件事**：① 依赖自管（vitepress/mermaid 装在 `docs/package.json`，不占根）；② **产物可单独部署**——`docs/.vitepress/dist` 是纯静态文件，跟 `packages/*` 的发布流程完全解耦。部署到子路径用 `DOCS_BASE=/runko/ pnpm docs:build`，不用改配置。

### 命令边界（容易踩）

- 根 `pnpm build` / `typecheck` / `test` 只 filter `./packages/*`，**不覆盖 apps、examples 与 docs**；动了 apps 要进对应目录跑它自己的 `typecheck`/`lint`/`test`。
- CI（`.github/workflows/ci.yml`）跑的是 `pnpm -r build|typecheck|test`，覆盖**全部** 24 个成员——本地只跑根脚本会漏掉 apps/examples/docs 的问题。
- 集群端到端（`test:cluster` / `test:cluster-handover` / `test:cluster-console` / `test:lab`，真 Docker 起多节点）单独一个 workflow `.github/workflows/cluster-e2e.yml`：四套并行，只在改到 core / agent / persist-* / stream-redis / node-server / chat-shared 时、合入 main 时和手动触发时跑；失败时上传 `apps/node-server/logs/`。用的是演示模型，不需要也不会用任何密钥。
- **文档站的死链检查藏在 `pnpm -r build` 里**（`docs` 的 build 就是 `vitepress build`，构建时会校验全站链接）；`typecheck` 查的是 `.vitepress/` 下的配置。但 **front matter 体检（`docs:check`）不在 `-r` 的三个脚本里**，CI 单列了一步。
- chat 应用另有根级 `chat:bootstrap`（建库 + 生成 OpenAPI 与前端 client）、`chat:server`、`chat:web`，Cloudflare 版是 `cf:dev`（本地 `wrangler dev`，常驻）与 `cf:deploy`（加 `--dry-run` 只做本地那几步）；文档站有 `docs:dev` / `docs:build` / `docs:preview` / `docs:check`（都是 `--filter @runko/docs` 的快捷方式）。
- **本地真库**在根目录 `compose.yaml`（Postgres 5433 · MySQL 3307 · MongoDB 27018 · Redis 6380，镜像与 CI 一致）：`db:up` 起、`db:down` 停，`test:db` 带上三个真库跑 `packages/*` 的测试。不起它时，`pnpm test` 里需要真库的那几档全是 skip。Postgres 里 `runko` 是测试库（测试会清表），chat 应用开发用 `runko_dev`。
- **lint 跟其余三个根脚本不一样：`pnpm lint` / `pnpm lint:fix` 走的是 `pnpm -r`，覆盖全部 23 个有 lint 脚本的成员**（`packages/*` 十七个 + `examples` + 五个 app；只有 `docs` 没配——它的源码里没有可 lint 的 JS/TS，`.vitepress/cache` 全是构建缓存）。规则分两套：`packages/*`、`examples` 与 `cloudflare-worker-server` 引根目录的 `eslint.config.base.js`（共享基线，目前只有「花括号强制」一条）；`web`、`node-server`、`chat-shared`、`cloudflare-server` 各有自己的完整配置（prettier + import 排序，`web` 另有 react-hooks），不引基线。
- **给 app 的配置加规则时，位置很关键**：这四个 app 的配置最后一项是 `eslint-config-prettier`，它会把 `curly` 这类「特殊规则」直接关掉。新规则若被它覆盖，必须写在它**后面**的配置块里（`curly: ['error', 'all']` 就是这么加的——`all` 档只加括号、不动折行，与 prettier 不冲突）。
- **根 `package.json` 的 `typescript` 是 `^6.0.3`，跟 catalog 的 `^7.0.2` 不一致，这是故意的**：`typescript-eslint` 至今（8.67）的 peer 范围是 `>=4.8.4 <6.1.0`，装在 TS 7 上一 import 就崩（`Cannot read properties of undefined (reading 'Cjs')`）。根上这份 TS 6 只给 lint 工具链用；`packages/*` 各自的 `typescript: catalog:` 仍是 7.0.2，编译不受影响（四个 app 早就为同一原因把自己钉在 `^6.0.3`）。**typescript-eslint 支持 TS 7 后可以撤掉这个钉子。**

### dev server 归我自己管（硬性规范）

- **不要主动起常驻进程**——`chat:server`、`chat:web`、`db:up`、任何 `dev` / `--watch` 脚本，一律别起，后台运行也不行。**只有我明确说「你起一个」时才起。**
- **为什么**：这类进程跑完不退、会被你的会话持有；攒几轮下来就是一堆占着端口的孤儿 watcher，我这边还不一定看得见。要验证改动，用**跑完即退**的命令：`typecheck` / `test` / `build`，或对着我已经起好的服务 `curl`。
- **确实需要一个跑着的服务才能验证**时：别自己起，告诉我要起什么、监听哪个端口、你接下来要拿它验什么，让我起。可以提示我用 `! pnpm chat:server`（`!` 前缀在会话里执行，输出直接进上下文）。
- **别擅自杀我的 dev server**。要清理先问，并说清哪个 PID / 端口、为什么该清。

## 术语纪律

- 所有对话与文档中使用的项目术语，必须在 [docs/terms.md](./docs/terms.md) 中有明确定义。使用未登记的新术语前，先在术语表加词条（主术语 + 一句话定义），再在正文使用。
- 一个概念只有一个**主术语**。文档、代码、对话一律使用主术语；术语表「同义词（退役）」列里的叫法不得再使用，只作读旧文档时的对照。发现同一概念长出第二个名字，就地合并进术语表：择优定主术语，其余进同义词列。
- 主术语括号里的英文/代码标识符属于主术语本身（行文用中文、代码用括号里的名字），不算同义词。
- 新文档不再自建术语块，开头引用 docs/terms.md 即可；存量文档的术语块在下次修订时迁入术语表。

## 文档规范

- **路径形状**：`docs/<分层>/<视角>/<slug>.md`（三视角：`features/` 功能手册、`tech/` 技术方案、`plans/` 施工进展，同一个功能的 slug 必须一致；除 `docs/terms.md`、`overview.md`、`index.md` 与 `README.md` 外均按层归位）。
- **front matter 与规范全文**：新建或修订 `docs/` 文档（含 VitePress 站内构建、mermaid 图、附录与引用纪律）前，必须遵循 [docs-conventions.md](./.agents/rules/docs-conventions.md)。
- **强制验证**：改完文档必跑 `pnpm docs:check && pnpm docs:build` 验证 front matter 与全站死链（`docs:dev` 属常驻进程，不要主动起）；正文泛型（如 `` `<T>` ``）须放反引号内。
- **引用纪律**：一个功能的三视角互相链接，使用术语必引 [docs/terms.md](./docs/terms.md)。

## 代码注释规范

**注释和文档不是两个抄本，是两种职责。** 分工按「**什么时候必须跟着改**」划，不按「重不重要」：

| 放哪 | 判据 | 例子 |
| --- | --- | --- |
| **注释** | **改这几行代码时，这条注释必须跟着改** | 为什么这里是 `z.any()`（没有可复用的 schema，`z.ZodType<T>` 把 `any` 关住了）；为什么 `seq` 是可选的；某个坑的实测结论 |
| **文档** | 改代码不会让它失效，**只有改方案才会** | 方案取舍、否决过的备选、验收结论、历史演进 |
| **哪都不放** | 代码自己说得出口的 | 「这个字段是字符串」 |

按这条判据，**历史一律进文档，代码里一行不留**。读代码的人要知道「现在是什么」；想知道「为什么变成这样」的人会去翻文档，而且只有文档那份有人维护。

### 三条硬规矩

1. **注释里禁止写「以前是 X」。** 这类句子描述的东西已经不在代码库里，**没有任何手段能验证它是真是假**，只会一直躺着误导人。同理禁止写工单号（`P13-5-2c` 这种）与「本工单范围」——它们的读者早就不存在了。
2. **引用单向：注释可以引文档，文档别引代码行号。** 引文件名与符号名可以，引行号必烂。
3. **注释里的文档链接会被检查。** `pnpm check:doc-links`（已挂进 `pnpm lint` 与 CI）扫源码注释里的 `docs/**.md`，指向不存在的文件就报错，并给出正确路径。

> **为什么要有第 3 条**：2026-09-18 扫过一次——`docs/` 里的链接有 `pnpm docs:build` 做死链检查，**零失效**；源码注释里的文档路径没有任何检查，于是 docs 改成分层目录之后，**807 处引用、33 个路径，全部指向不存在的文件**，没人发现。差别不在纪律，在有没有守门员。

### 写法

- **一句话只说一件事。** 一句跨 5 行、套三层括号的注释，读的人得先解析语法再理解内容。
- **单个注释块别超过 25 行。** 超了就该分小节（`## 小标题`）或挪进文档。
- **中文。** 标识符、类型名、代码片段保持原样，那是代码不是文字。
- **块注释里别写含 `*` 加 `/` 的路径通配**——那会提前闭合注释，报错还会指向几十行之外的位置。

## 编排效率（主线程派活时）

- **小改动自己内联做**，别派 subagent——几行的 bug/改动，派一个 agent 光加载上下文+自测就是几十分钟，自己改反而几分钟。派 agent 留给「多文件、需通读、有明确验收标准」的成块工单。
- **独立的活并行扇出**：改不同文件/包、彼此无依赖的工单，同一条消息里多个 Agent 并发后台跑，别串行排队。耦合的（core→server→web 这种）才串。
- **机械活拆小 + 选便宜档**：批量改名/字面量替换这类无需推理的任务，用小工单 + Agent 的 `model`/`effort` 调低档，别配全套重流程。
- **大规模独立扇出**（一次性迁很多文件/审很多点）才考虑 workflow，且需用户显式 opt-in（说「用 workflow」），不设默认。
- **成块功能与验收编排**：使用 `.agents/agents/` 下的 4 个专职 subagent（`coder`、`e2e-tester`、`tester`、`orchestrator`），严格遵循常驻规则 [testing-and-e2e.md](./.agents/rules/testing-and-e2e.md) 的 E2E-First、基于 `features/` 并行盲写、红灯合法交付与分权审计流程；编写或运行真浏览器 E2E（含本地 `qwen3:30b` 与录屏验收）前请先阅读 [.agents/skills/e2e/SKILL.md](./.agents/skills/e2e/SKILL.md) 与 [.agents/skills/runko-e2e/SKILL.md](./.agents/skills/runko-e2e/SKILL.md)。

## 版本管理与提交规范

本仓库用 changesets 管理多包版本与 changelog，配合 Conventional Commits 提交。完整规范、changeset 生成时机与 `packages/*` 范围界定见 [release-and-git.md](./.agents/rules/release-and-git.md)；日常可使用工作区技能 `.agents/skills/` 下的 `commit`、`split-commits` 与 `release`。
