---
trigger: model_decision
description: "在提交代码、拆分 commit、生成 changeset 或执行版本发布时必须遵循的 changesets 版本管理与 Conventional Commits 规范。"
---

# 版本管理与提交规范

## 版本管理机制

本仓库用 changesets 管理多包的独立版本与 changelog。**版本号由 changeset 文件决定，不由 commit message 决定。**

每次有面向用户的改动，都要生成一个 changeset 文件放在 `.changeset/` 下。
纯内部改动（如仅改测试、CI、注释）不需要 changeset。

**范围只限 `packages/*`**——`apps/*`、`examples` 与 `docs` 是 `private: true` 的不发布成员（见根 [AGENTS.md](../../AGENTS.md)「仓库拓扑」），没有版本号也不进 CHANGELOG，改它们不写 changeset。

## changeset 文件格式

文件名随意（如 `.changeset/some-name.md`），内容：

```
---
"@scope/包名A": <major|minor|patch>
"@scope/包名B": <major|minor|patch>
---

变更说明（会进 CHANGELOG，写给用户看，说清"现在能做什么/修了什么"）
```

升级级别判断：

- `major`：破坏性变更（API 删除/签名改变/行为不兼容）
- `minor`：新增功能，向后兼容
- `patch`：bug 修复、内部优化，不改 API

## 判断改动影响哪些包

生成 changeset 前，必须先 `git diff --staged` 看改动落在哪些包的目录下，逐个判断：

- 改动直接落在某包的 `src` → 该包需要升级版本
- 只改了某包的测试/文档 → 通常不需要 changeset
- 拿不准某个改动算 `major` 还是 `minor` → 问我，不要猜。破坏性判断尤其要谨慎，宁可问。

## Commit 规范（仍使用 Conventional Commits）

commit message 用 Conventional Commits 格式（`feat:`/`fix:`/`docs:` 等），但它只影响历史可读性，不决定版本号。

- 一次 commit 只做一件事
- 不要加 AI 工具生成署名或 co-author 尾注
- changeset 文件和对应的代码改动放在同一个 commit 里
