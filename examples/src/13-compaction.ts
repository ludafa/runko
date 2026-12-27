/**
 * 13-compaction — 长会话与单轮多步上下文压缩（docs/logic/engine/tech/compaction.md）。
 *
 * 1. 确定性段（零 key、零网络）：
 *    - 在单轮内通过 `read-file` 读出大文件，触发自动压缩（`trigger: "auto"`）；
 *    - 启用 `rehydrate.recentFiles: "content"`，验证压缩后 `readState` 被同步回填，
 *      模型无需重新 `read-file` 即可直接 `edit-file` 成功；
 *    - 调用 `session.compact({ instructions })` 手动压缩，展示严格 append-only 账本
 *      中原始消息与检查点共存。
 * 2. 真实模型段（经 `./shared/model.ts` gate：未配置模型 key 时打印指引并干净 exit 0）：
 *    - 跑多轮对话并观察 `cachedInputTokens` 与手动 `session.compact()`。
 *
 * 运行：`pnpm example 13`
 */
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import {
  createSession,
  createSessionReadState,
  defineAgent,
  RunkoFS,
} from "@runko/sdk";
import type { CompactionEvent } from "@runko/sdk";
import { resolveModel } from "./shared/model.ts";

function usageWith(inputTokens: number, outputTokens = 24) {
  return {
    inputTokens: {
      total: inputTokens,
      noCache: inputTokens,
      cacheRead: undefined,
      cacheWrite: undefined,
    },
    outputTokens: {
      total: outputTokens,
      text: outputTokens,
      reasoning: undefined,
    },
  } as const;
}

function textStream(text: string, inputTokens = 400) {
  return simulateReadableStream({
    chunks: [
      { type: "stream-start" as const, warnings: [] },
      { type: "text-start" as const, id: "t1" },
      { type: "text-delta" as const, id: "t1", delta: text },
      { type: "text-end" as const, id: "t1" },
      {
        type: "finish" as const,
        finishReason: { unified: "stop" as const, raw: undefined },
        usage: usageWith(inputTokens),
      },
    ],
    initialDelayInMs: null,
    chunkDelayInMs: null,
  });
}

function toolCallStream(
  toolCallId: string,
  toolName: string,
  input: Record<string, unknown>,
  inputTokens = 400,
) {
  return simulateReadableStream({
    chunks: [
      { type: "stream-start" as const, warnings: [] },
      {
        type: "tool-call" as const,
        toolCallId,
        toolName,
        input: JSON.stringify(input),
      },
      {
        type: "finish" as const,
        finishReason: { unified: "tool-calls" as const, raw: undefined },
        usage: usageWith(inputTokens),
      },
    ],
    initialDelayInMs: null,
    chunkDelayInMs: null,
  });
}

function isSummaryPrompt(
  prompt: readonly { role: string; content: unknown }[],
): boolean {
  const last = prompt.at(-1);
  if (last?.role !== "user") {
    return false;
  }
  const text =
    typeof last.content === "string"
      ? last.content
      : Array.isArray(last.content)
        ? last.content
            .map((part) =>
              typeof part === "object" && part !== null && "text" in part
                ? String(part.text)
                : "",
            )
            .join("\n")
        : "";
  return text.includes("Summarize the earlier conversation");
}

async function deterministicSection(): Promise<void> {
  console.log("--- 1. 确定性演示：自动压缩 + content 水合 + 手动 compact() ---\n");

  const initialContent = [
    "export const timeoutMs = 3000;",
    ...Array.from({ length: 120 }, (_, i) => `// padding line ${String(i + 1)}`),
    "",
  ].join("\n");
  const fs = RunkoFS.fromMemory({
    "/src/config.ts": initialContent,
  });
  const readState = createSessionReadState();
  const events: CompactionEvent[] = [];

  let mainStep = 0;
  const mockModel = new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      if (isSummaryPrompt(prompt)) {
        return {
          stream: textStream(
            [
              "1. Primary Request and User Constraints: update timeoutMs in /src/config.ts.",
              "2. Completed Work & File References: read /src/config.ts.",
              "3. Key Decisions & Rationale: preserve existing padding lines.",
              "4. Errors, Fixes & Abandoned Approaches: none.",
              "5. Current Working State: ready to edit /src/config.ts.",
              "6. Next Steps: change timeoutMs from 3000 to 5000.",
            ].join("\n"),
            320,
          ),
        };
      }

      mainStep += 1;
      if (mainStep === 1) {
        return {
          stream: toolCallStream("read-1", "read-file", { path: "/src/config.ts" }, 200),
        };
      }
      if (mainStep === 2) {
        return {
          stream: toolCallStream(
            "edit-1",
            "edit-file",
            {
              path: "/src/config.ts",
              old_string: "export const timeoutMs = 3000;",
              new_string: "export const timeoutMs = 5000;",
            },
            300,
          ),
        };
      }
      return {
        stream: textStream("已将 /src/config.ts 的 timeoutMs 更新为 5000。", 350),
      };
    },
  });

  const agent = defineAgent({
    model: mockModel,
    compaction: {
      contextWindow: 12_000,
      triggerTokens: 600,
      keepRecentTokens: 0,
      rehydrate: { recentFiles: "content", plan: true, skills: true },
      reactiveOnOverflow: false,
    },
  });

  const session = createSession(agent, {
    fs,
    readState,
    onCompactionEvent: (event) => {
      events.push(event);
    },
  });

  const result = await session.send("把 /src/config.ts 里的 timeoutMs 改成 5000");
  const updated = new TextDecoder().decode(await fs.readFile("/src/config.ts"));
  const manual = await session.compact({ instructions: "保留 /src/config.ts 路径与变更结论" });
  const ledger = session.toJSON().messages;
  const checkpoints = ledger.filter((msg) => msg.metadata?.compaction !== undefined);

  console.log("自动压缩事件:", events.map((e) => `${e.phase}:${e.trigger}`));
  console.log("readState[/src/config.ts] 已水合:", readState.get("/src/config.ts") !== undefined);
  console.log("edit-file 生效:", updated.includes("timeoutMs = 5000;"));
  console.log("最终回复:", result.finalResponse);
  console.log("手动压缩结果:", {
    compacted: manual.compacted,
    trigger: manual.entry?.metadata?.compaction?.trigger,
    instructions: manual.entry?.metadata?.compaction?.instructions,
  });
  console.log("账本总条数 (严格 append-only):", ledger.length);
  console.log("检查点条数:", checkpoints.length);
}

async function modelDrivenSection(): Promise<void> {
  const model = resolveModel();

  console.log("\n--- 2. 真实模型演示：多轮对话 + 前缀缓存观测 + 手动 compact() ---\n");

  const agent = defineAgent({
    model,
    compaction: {
      contextWindow: 128_000,
      rehydrate: { recentFiles: "paths", plan: true, skills: true },
    },
  });
  const session = createSession(agent, {
    fs: RunkoFS.fromMemory({ "/README.md": "# demo\n" }),
  });

  const r1 = await session.send("请简短列出 /README.md 的内容。");
  console.log("Turn 1 usage:", r1.usage);
  const r2 = await session.send("再确认一下你刚才读取的文件名。");
  console.log("Turn 2 usage (关注 cachedInputTokens):", r2.usage);

  const manual = await session.compact({ instructions: "保留已读取的文件路径" });
  console.log("Manual compact:", {
    compacted: manual.compacted,
    tokensBefore: manual.tokensBefore,
    tokensAfter: manual.tokensAfter,
    summarizedMessageCount: manual.summarizedMessageCount,
    durationMs: manual.durationMs,
  });
}

await deterministicSection();
await modelDrivenSection();
