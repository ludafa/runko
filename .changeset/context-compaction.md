---
"@runko/core": minor
"@runko/agent": minor
"@runko/sdk": minor
---

新增上下文压缩（compaction）能力：支持在步边界与轮首基于单步真实 `lastStepInputTokens` 水位自动压缩、遇上下文超限错误时触发一次溢出兜底重试、连续失败与不收敛熔断保护，以及通过 `Session.compact()` / `AgentRuntime.compact()` 进行手动压缩（零改表，以严格 append-only 检查点消息落入现有 `agent_ledger`）。同时补充确定性上下文水合（任务计划、已激活技能、近期文件路径或预算内正文重注并同步 `readState`）和 `data-compaction-status` 直播进度事件。
