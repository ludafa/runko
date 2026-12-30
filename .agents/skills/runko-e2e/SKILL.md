---
name: runko-e2e
description: 在 Runko 仓库中编写、运行、录屏验收并排查基于 e2e-inc/e2e（@e2e-dev/web）的真浏览器黑盒端到端测试。覆盖临时隔离端口 + 临时 SQLite + 本地 Ollama（默认 qwen4:35b-a3b-dflash2-nvfp4）/ 演示模型双档启动、@ui-sdk 与 Tiptap 语义定位符、上下文压缩等 P0/P1/P2 场景地图，以及 --video on 录屏与 Contact Sheet 网格审片闭环。当用户要求为 Runko 编写/运行真浏览器 E2E、接入本地 LLM 测效果、录屏验收或排查 E2E 失败时使用。
---

# Runko 真浏览器黑盒 E2E 指南

将 `e2e-inc/e2e`（`e2e@0.26.1`、`@e2e-dev/web@0.17.2`、`@e2e-dev/html-reporter@0.0.4`）与 Runko 的隔离运行基座、黑盒分权规范及本地模型能力结合起来，在不碰开发库与用户 dev server 的前提下跑通真实全栈链路并产出可审片视频。

前置必读：

- 通用框架语法：[e2e](../e2e/SKILL.md)
- 仓库测试与分权铁律：[testing-and-e2e.md](../../rules/testing-and-e2e.md)
- 术语定义：[docs/terms.md](../../../docs/terms.md)

---

## §1 分层边界与硬红线

| 层级 | 工具 | 负责范围 | 位置 |
|---|---|---|---|
| 底层单测 / 契约测试 | Vitest | 纯算法、token 预算、解析器、数据库/沙盒适配器契约 | `packages/*/test`、`packages/conformance` |
| 服务端多进程 / API 集成 | Vitest | 无浏览器多副本/交权/挂起/集群编排测试 | `apps/node-server/test/e2e` |
| 前端组件黑盒回放 | Vitest + Testing Library | 单页组件状态与回放边界 | `apps/web/src/**/__tests__` |
| **真浏览器黑盒全栈 E2E** | **`e2e`（`@e2e-dev/web`）** | 真实 Chromium + Vite 前端 + `node-server` + SQLite + 真 LLM（如 `qwen3:30b`）+ 刷新持久化 + 录屏 | **`e2e/*.e2e.test.ts`** |

### 硬红线

1. **严格黑盒隔离**：`e2e/eslint.config.js` 启用 `no-restricted-imports`，禁止导入 `apps/*/src/**`、`packages/*/src/**`、`@runko/*`、`@runko-chat/*`；严禁 `test.skip`、`describe.skip`、`test.only`、`describe.only` 与裸 `waitForTimeout`。
2. **红灯合法交付 & 反妥协**：发现产品缺陷时忠实保留红灯与 Trace/截图/视频，不得放宽断言、拉长盲等或跳过测试凑绿。
3. **零孤儿常驻进程**：所有 E2E 必须经 `e2e/run-e2e.mjs` / `e2e.config.ts` 启动与回收临时服务，**绝不**手动在后台拉起 `chat:server` / `chat:web` / `db:up`，也不杀用户自有的 dev server。
4. **不碰开发库与 `.env`**：后端启动器 `e2e/start-api-server.ts` 不加载 `.env`，并显式清空全部外部云密钥，确保只落盘临时 SQLite、只暴露 `local` [本地沙盒](../../../docs/terms.md)。
5. **代码门禁**：`e2e/` 保持零 `any`、零 `as` 类型断言、零 `!` 非空断言。

---

## §2 隔离运行环境（临时端口 + 临时 SQLite + 双模型档）

运行链路：

1. `e2e/run-e2e.mjs` 在调用 `e2e` CLI **之前**：
   - 检查 `apps/chat-shared/dist/index.js` 是否已构建（缺则自动构建，也可用 `E2E_BUILD_SHARED=1` 强制重编）；
   - 向 OS 申请两个空闲 TCP 端口（`E2E_SERVER_PORT`、`E2E_CLIENT_PORT`）并在 `os.tmpdir()` 创建临时目录与 `runko-e2e.db`（`E2E_DATABASE_PATH`）；
   - 当 `E2E_MODEL_MODE=ollama` 且子命令为 `run` 时，预检 `http://127.0.0.1:11434/api/tags` 确认 Ollama 在线且目标模型已安装（缺则直接报错，**绝不静默降级**）；
   - 设置 `E2E_TELEMETRY_DISABLED=1` 与 `E2E_UPDATE_CHECK_DISABLED=1`，运行结束后在 `finally` 彻底删除临时 SQLite 目录。
   > 为什么不在 `e2e.config.ts` 顶层随机挑端口？因为 runner 和 worker 会分别加载配置并校验摘要，顶层动态值会触发 `CONFIG_NOT_DETERMINISTIC`。
2. `e2e.config.ts` 用 `defineService` 拉起 `e2e/start-api-server.ts`（轮询 `/health` 就绪，日志写 `.e2e/logs/api.log`），再用 `targets[0].app.command` 拉起 `@runko-chat/web` Vite（注入 `SERVER_PORT` / `SERVER_URL` 代理，日志写 `.e2e/logs/app.log`）。
3. `e2e/start-api-server.ts` 强制 `DATABASE_URL=''`、`DATABASE_PATH=<临时库>`，启动时自动迁移建表；退出时转发 `SIGTERM`/`SIGINT` 让 `node-server` 优雅收尾。

### 常用命令

```bash
pnpm test:e2e                                              # 默认本地 Ollama qwen4:35b-a3b-dflash2-nvfp4（失败保留录屏）
pnpm test:e2e:video                                        # 全程录屏（--video on）+ 内嵌 HTML 报告
pnpm test:e2e:demo                                         # 离线演示模型档（零 LLM 依赖）
pnpm test:e2e:report                                       # 在浏览器打开 .e2e/report.html
pnpm typecheck:e2e                                         # 单独校验 e2e/ 与 e2e.config.ts 类型
```

### 可选环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `E2E_MODEL_MODE` | `ollama` | `ollama`（真本地模型）或 `demo`（内置[演示模型](../../../docs/terms.md)） |
| `E2E_OLLAMA_BASE_URL` | `http://127.0.0.1:11434/v1` | Ollama OpenAI 兼容端点（走 `@ai-sdk/openai-compatible` 保留 `delta.reasoning` 思考流，严禁改 `0.0.0.0`） |
| `E2E_OLLAMA_MODEL` | `qwen4:35b-a3b-dflash2-nvfp4` | 本机已安装的 Ollama 模型名（勿对已存在模型盲跑 `ollama pull`） |
| `E2E_CONTEXT_WINDOW` | `36000` | 传给 `RUNKO_CONTEXT_WINDOW`（`36000` 对应自动压缩触发阈值 `3616` tokens） |
| `E2E_APPROVAL_MODE` | `off` | 审批分类器档位，测审批卡片场景可按需传 `dangerous` |
| `E2E_SERVER_PORT` / `E2E_CLIENT_PORT` | OS 动态分配 | 仅需固定调试端口时显式指定 |
| `E2E_DATABASE_PATH` | 临时目录自动创建 | 显式传入时由调用方自行管理清理 |
| `E2E_BUILD_SHARED` | 未设置 | 设为 `1` 强制重编 `@runko-chat/shared` |

---

## §3 Runko 界面语义契约与定位指南

优先使用用户可见语义定位器，不依赖内部 CSS class：

| 区域 | 推荐定位方式 | 说明 |
|---|---|---|
| 登录 / 注册 | `getByLabel('Email')`、`getByLabel('Password')`、`getByRole('button', 'Sign in')` | 走 better-auth；未登录访问 `/chat` 会重定向 `/login` |
| 新建会话弹窗 | `getByRole('button', '新建会话')` → `getByLabel('标题')` → `getByRole('button', '建会话并开分支')` | 隔离环境仅暴露 `local` [本地沙盒](../../../docs/terms.md)，无需仓库字段 |
| [composer](../../../docs/terms.md) | `getByRole('textbox', '消息输入框')` | Tiptap `contenteditable`；优先 `fill()`，不触发更新时改 `tap()` + `browser.keyboard.type()` |
| 发送 / 停止 / 插话 | `getByRole('button', '发送')`、`getByRole('button', '停止本轮')`、`getByRole('button', '插入当前轮')` | 流式期间发送按钮切换为「停止本轮」 |
| [待发队列](../../../docs/terms.md) | 排队列表操作与 `role="alert"` | Enter 在流式期间默认[排队](../../../docs/terms.md)，`Alt+Enter` 为[插话](../../../docs/terms.md) |
| 上下文压缩 | `getByTestId('compaction-card')`、`getByTestId('compaction-status')`、`getByTestId('compaction-notice')` | 卡片触发器为可折叠按钮，标题含「已自动压缩上下文」或「已手动压缩上下文」 |
| 挂起提示 | `getByTestId('waiting-for-you')`、`getByTestId('waiting-for-you-badge')` | 停在审批/提问[挂起](../../../docs/terms.md)态时展示 |
| 页面错误 | `screen.getByRole('alert')` | 断言关键链路结束时无错误条 |

缺少稳定语义定位符时，**不翻业务源码迁就内部 class**，而是列出「定位符需求清单」交主线程转 `coder` 补充 `aria-label` 或显式 `data-testid`。

---

## §4 标准黑盒 E2E 编写模板

复用 `e2e/fixtures.ts` 中的 `test`、`describe`、`expect` 与辅助函数：

```ts
import {
  createLocalConversationViaUi,
  describe,
  expect,
  sendComposerMessage,
  test,
  waitForTurnIdle,
} from './fixtures.ts';

describe('示例：本地会话对话与刷新持久化', () => {
  test('sends a message and keeps history after reload', async ({
    app,
    authedUser,
    browser,
    screen,
  }) => {
    const prompt = `请记住代号 ${authedUser.runId}，用一句话回复，不需要调用工具。`;

    await createLocalConversationViaUi(app, browser, screen, '冒烟验收');
    await sendComposerMessage(screen, prompt);
    await waitForTurnIdle(screen, 120_000);
    await app.screenshot('01-replied');

    await browser.reload();
    await screen.getByText(authedUser.runId, { exact: false }).waitFor();

    await expect(
      screen.getByText(authedUser.runId, { exact: false }),
    ).toBeVisible();
    await expect(screen.getByRole('alert')).toHaveCount(0);
    expect(await authedUser.getPageErrors()).toEqual([]);
  });
});
```

---

## §5 Runko 浏览器 E2E 场景地图（P0 / P1 / P2）

| 优先级 | 建议文件 | 核心覆盖范围 | 推荐模型档 |
|---|---|---|---|
| **P0** | `e2e/compaction.e2e.test.ts` | 短对话不误压 → 自动压缩进度与折叠卡片 → 裸 `/compact` 压完即停 → `/compact <指令>` 压完即续 → 空会话提示 → 刷新持久化 | `ollama`（`qwen3:30b`） |
| **P0** | `e2e/auth-and-conversations.e2e.test.ts` | 未登录守卫跳转、注册/错误密码重试、新建多个会话、侧栏切换与刷新保持历史 | `demo` |
| **P1** | `e2e/approval-and-question.e2e.test.ts` | `E2E_APPROVAL_MODE=dangerous` 审批卡片（允许/会话内都允许/拒绝）、`ask-user` 提问与答复恢复 | `demo` |
| **P1** | `e2e/steer-queue-abort.e2e.test.ts` | [待发队列](../../../docs/terms.md)（Enter 排队/删第 2 项/清空）、[steer](../../../docs/terms.md) 插话、[停止](../../../docs/terms.md)本轮清空队列 | `demo` / `ollama` |
| **P2** | `e2e/skill-mention.e2e.test.ts` | `/skill` 提及原子标记块键盘交互、无候选时 `/` 正常回车发送 | `demo` |
| **P2** | `e2e/transport-reconnect.e2e.test.ts` | 设置页切换 SSE/WS 直播流通道、断线/刷新续传不重复不漏帧 | `demo` |

---

## §6 视频录制与人工审片闭环

1. **录制产物**：运行 `pnpm test:e2e:video` 后产出：
   - `.e2e/report.html`：内嵌截图、视频与 Trace 的单文件 HTML 报告（`pnpm test:e2e:report` 打开）；
   - `.e2e/results/<test-dir>/attempt-1/video/video.webm`：原始 1280×800 Playwright VP9 录屏；
   - `.e2e/results/<test-dir>/attempt-1/screenshots/*.png`：关键节点证据截图。
2. **交付前必做质检（严禁将临时审片图写进仓库）**：
   - `ffprobe -v error -show_entries format=duration:stream=codec_name,width,height,pix_fmt,color_range,color_space -of default=noprint_wrappers=1 <video.webm>` 检查编码、分辨率、时长；
   - 抽取 16 帧生成 4×4 Contact Sheet 到会话 `scratch/` 目录：
     ```bash
     ffmpeg -y -i <video.webm> \
       -vf "fps=16/<duration>,scale=320:200:force_original_aspect_ratio=decrease,pad=320:200:(ow-iw)/2:(oh-ih)/2,tile=4x4" \
       -frames:v 1 <scratch>/e2e-grid.png
     ```
   - 用 `read_file` 亲眼查看 `<scratch>/e2e-grid.png`，确认无白屏、无报错红条、无长段死等、能清楚看到关键卡片与刷新后状态。

---

## §7 高频踩坑与排错清单

1. **`CONFIG_NOT_DETERMINISTIC`**：绝不在 `e2e.config.ts` 顶层生成随机端口或临时路径，统一通过 `e2e/run-e2e.mjs` 环境变量传入。
2. **Tiptap `contenteditable` 输入**：`ComposerEditor` 挂了 `role="textbox"` 与 `aria-label="消息输入框"`；如发现 `fill()` 没启用「发送」按钮，改用 `tap()` + `browser.keyboard.type()`。
3. **本地 30B 模型超时**：`qwen3:30b` 单次推理约 5–25 秒，多轮 + 多次压缩测试耗时可达 60–180 秒；`e2e.config.ts` 已设 `timeout: 240_000`。
4. **`@runko-chat/shared` 未重编**：改了 `apps/chat-shared` 后跑 E2E 记得带 `E2E_BUILD_SHARED=1` 或先执行 `pnpm --filter @runko-chat/shared run build`。
5. **自动压缩触发阈值**：本地沙盒系统提示 + 内置工具固定开销约 `2,035` tokens；`E2E_CONTEXT_WINDOW=36000` 对应 `triggerTokens=3,616`。若测试调整导致未达阈值，可通过 `E2E_CONTEXT_WINDOW` 微调（切勿改产品代码凑测试）。
6. **排错顺序**：先看 `.e2e/results/<test>/trace.md` → 再看 `.e2e/logs/api.log` 与 `.e2e/logs/app.log` → 最后单跑 `pnpm test:e2e e2e/<file>.e2e.test.ts:<line> --retries 0`。
