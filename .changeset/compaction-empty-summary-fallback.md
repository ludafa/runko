---
"@runko/core": patch
---

修复默认上下文压缩策略在部分 OpenAI 兼容推理模型附带 `tools` 且 `toolChoice: "none"` 返回空摘要文本时直接失败的问题：自动降级为去掉 `tools` 重试一次。
