---
name: e2e
description: Writes, runs, and debugs web, mobile, desktop, and Electron end-to-end tests with e2e (e2e-inc/e2e, mixing agent goals with deterministic locator assertions), drives apps live over e2e mcp, and records video/HTML reports. Use when writing or running e2e tests, configuring e2e.config.ts, or troubleshooting e2e failures.
---

# e2e（通用框架参考）

本仓库安装的是稳定版 `e2e@0.26.1`、`@e2e-dev/web@0.17.2`、`@e2e-dev/html-reporter@0.0.4`。编写本项目业务 E2E 时，请同时阅读 [runko-e2e](../runko-e2e/SKILL.md)。

## 查证自带文档（不要凭记忆猜 API）

完整、与当前安装版本匹配的文档位于 `node_modules/e2e/docs/`，公共类型定义位于 `node_modules/e2e/dist/` 与 `node_modules/@e2e-dev/web/dist/`：

| 任务 | 查看 `node_modules/e2e/docs/` |
|---|---|
| 配置、`defineConfig`、`defineService`、`app.command`、录屏 | `quickstart.mdx`, `reference/config.mdx`, `services.mdx` |
| 测试结构、钩子、fixtures、认证会话 | `reference/test.mdx`, `fixtures.mdx`, `authentication.mdx` |
| `app` / `browser` / `screen` / `Locator` / `expect` | `reference/app.mdx`, `reference/web.mdx`, `reference/screen.mdx`, `reference/expect.mdx` |
| CLI 参数、CI、Reporters | `reference/cli.mdx`, `ci.mdx`, `reference/reporters.mdx` |
| 调试失败、trace 页面、错误码 | `debugging.mdx`, `reference/errors.mdx` |
| Agent 步骤与回放缓存 | `agent-steps.mdx`, `reference/agent.mdx`, `cache.mdx` |
| MCP 实时会话与探索 | `reference/mcp.mdx`, `explore.mdx` |

## `0.26.1` 关键 API 口径（勿与 `0.27` nightly 混淆）

- **服务与目标**：用 `defineService` 声明前置依赖（如隔离 API 进程），在 `targets[].app` 上声明 `{ url, readyUrl, identity, command }`；`command.env: ({ services }) => ...` 注入依赖地址。
- **Web Fixtures**：从 `@e2e-dev/web` 导入 `test` / `describe`，获得 `app`（`open` / `restart` / `clearState` / `screenshot` / `baseUrl`）、`browser`（`goto` / `reload` / `url` / `waitForURL` / `cookies` / `evaluate` / `addInitScript` / `keyboard` / `mouse`）和 `screen`（`getByRole` / `getByLabel` / `getByPlaceholder` / `getByText` / `getByTestId`）。
- **遥测与更新检查**：`0.26.1` 顶层配置不接受 `telemetry` 键；通过环境变量 `E2E_TELEMETRY_DISABLED=1` 与 `E2E_UPDATE_CHECK_DISABLED=1` 关闭。
- **录屏与报告**：配置 `video: 'retain-on-failure'`（运行期可用 `--video on` 覆盖），内置 Playwright `page.screencast.start` 写出 `.webm`；`htmlReporter({ media: 'embed' })` 产出单文件 `.e2e/report.html`。

## 编写与调试规则

1. **先打开应用**：每个 UI 测试以 `await app.open('/path')` 或 `await browser.goto('/path')` 开头，否则抛出 `APP_NOT_OPEN`。
2. **arrange → act → assert**：一个顶层 `describe` 对应一个特性，一条 `test` 验证一个行为，断言集中放在末尾。中间就绪等待用 `locator.waitFor()` / `browser.waitForURL()` / `expect.poll()`，严禁裸 `waitForTimeout` 或睡固定毫秒。
3. **严格定位器**：优先 `getByRole` / `getByLabel` / `getByText` / `getByTestId`；多匹配会抛 `LOCATOR_AMBIGUOUS`，用 `.filter({ hasText })` 或父容器收窄。对带 `role="textbox"` 的 `contenteditable`（如 Tiptap），`fill()` 可用，如需触发键盘事件则使用 `pressSequentially()` 或 `browser.keyboard.type()`。
4. **列表变异测第 2 项**：验证编辑、切换或删除列表行时，先准备 A、B 两项，操作第 2 个可见项，再同时断言第 2 项变化且第 1 项未受影响。
5. **用例独立可重跑**：不依赖其他用例遗留状态，通过 fixture 的 `try`/`finally` 负责数据与资源回收。
6. **快速排错**：单跑失败用例 `pnpm test:e2e e2e/<file>.e2e.test.ts:<line> --action-timeout 5000 --retries 0`，优先读 `.e2e/results/<test>/trace.md` 与 `.e2e/logs/{api,app}.log`；不要手改 `.e2e/`。
7. **反妥协**：禁止无理由 `test.skip` / `describe.skip` / `test.only` / 放宽断言来凑绿。
