---
trigger: always_on
description: "Runko 测试策略与独立黑盒 E2E 验收治理规则（E2E-First、盲写隔离、红灯合法交付、僵局仲裁）。"
---

# 测试策略与独立 E2E 验收规则

所有术语以 [docs/terms.md](../../docs/terms.md) 为准（如[会话](../../docs/terms.md)、[轮](../../docs/terms.md)、[步](../../docs/terms.md)、[账本](../../docs/terms.md)、[挂起](../../docs/terms.md)、[恢复](../../docs/terms.md)、[停止](../../docs/terms.md)、[待发队列](../../docs/terms.md)、[插话](../../docs/terms.md)、[演示模型](../../docs/terms.md)、[本地沙盒](../../docs/terms.md)、[自动压缩](../../docs/terms.md)）。

## 1. E2E-First 测试选型准则

- **用户可感知的功能与边界一律优先用 E2E 覆盖**：包含页面交互、鉴权与路由守卫、跨模块/前后端联动、直播流断线续传与回放、审批/提问的挂起与恢复、待发队列/插话/停止、自动压缩分隔条展示与错误提示。
- **底层单测只补 E2E 难穷举的纯逻辑与契约**：例如复杂解析器/切分器边界、token 预算算法、持久化与沙盒适配器的底层契约一致性；**不再**为了凑单测覆盖率去 mock 内部业务模块。

## 2. 四角色职责与物理边界（`PreToolUse` Hook 强制拦截）

| 角色 | 唯一职责 | 写入范围 | 禁区（越界即拦截/返工） |
|---|---|---|---|
| `e2e-tester` | 独立黑盒产品验收官：直接依据 `features/` 站在用户角度写 E2E | `e2e/**`、`*.e2e.test.*`、`.tmp/**` | 禁读业务源码 `packages/*/src/**` 与 `apps/*/src/**`（仅开放 `apps/chat-shared/src/agent/demo-model.ts`）；禁读 `coder` 汇报；禁改任何产品源码 |
| `coder` | 产品功能实现与修复缺陷 | 产品源码与配置 | 禁建/禁改 `e2e/**`、`**/*.test.*`、`**/*.spec.*`、`test/`/`__tests__/`；禁向 `e2e-tester` 透传实现细节 |
| `tester` | 底层纯逻辑单测、包内集成测试与契约测试补充者 | `*/test/**`、`*/__tests__/**`、`*.{test,spec}.*`、`packages/conformance/src/**`、`.tmp/**` | 禁改产品业务源码；禁写 `e2e/**` 与 `*.e2e.test.*` |
| `orchestrator` | 独立验收与分权审计员 | `.tmp/**`、`docs/**/plans/**`（验收回填） | 不写业务代码、不写正式测试、不派 subagent |

## 3. 主线程派单流程（并行盲写，先立靶子）

1. **先把用户考纲写清楚**：每个新功能的 `docs/<分层>/features/<slug>.md` 必须包含大白话 **「验收场景（用户视角）」** 清单（当用户做 X → 界面/公开接口应看到 Y）。
2. **并行盲派，绝不串供**：`features/` 定稿后，主线程同时（或优先）开启**全新独立上下文**分别派发 `e2e-tester` 与 `coder`：
   - 严禁从 coding 会话 fork `e2e-tester`；
   - 严禁把 `coder` 的实现思路、diff 摘要或内部字段转述给 `e2e-tester`。
3. **无侵入定位符协作**：`e2e-tester` 优先用用户可见语义定位元素（`getByRole` / `getByLabel` / `getByText`）；确实缺少稳定定位符时，**不翻源码迁就内部 class**，而是列出「定位符需求清单」（如 `aria-label` 或显式 `data-testid`），由主线程转 `coder` 补到页面上。

## 4. 反妥协铁律与僵局仲裁

1. **红灯即合法完成交付**：对 `e2e-tester` 而言，「忠实按 `features/` 写完用例并跑出红灯缺陷（附 Playwright Trace/截图/手册条款）」与「全部场景跑绿」是**同等圆满的完成状态**。
2. **失败默认怀疑实现**：E2E 跑挂时，绝不允许 `e2e-tester` 通过放宽断言、改模糊匹配、拉长盲等或加 `test.skip` 来凑绿。
3. **分歧必须仲裁，禁止私下协商**：`coder` 若认为某条 E2E 不合理或需求有歧义，必须上报主线程/用户，以 `docs/<分层>/features/<slug>.md` 为唯一裁决基准——手册写明了就由 `coder` 改代码；手册含糊或需求变更，则先修订 `features/` 再让 `e2e-tester` 按新手册更新用例。

## 5. `e2e/` 代码门禁约定

- 后续搭建 `e2e/` 工作区包时，必须在其 ESLint 配置中启用 `no-restricted-imports`，禁止导入 `apps/*/src/**` 与 `packages/*/src/**` 内部源码，并禁用无理由 `test.skip`、`test.only` 与裸 `waitForTimeout`。
- 所有真浏览器 E2E 必须使用隔离临时端口与临时存储（跑完即停），严格遵守根目录 `AGENTS.md`「dev server 归我自己管」的规范。
