/**
 * 14-subagent — 子代理轻档并行扇出与 OverlayFS 隔离合并（docs/logic/orchestration/tech/subagent.md）。
 *
 * 1. 确定性段（零 key、零网络）：
 *    - 同一步并行派发 2 个只读 `spawn-agent` 子代理，打印父消息 `usage`、
 *      `lastStepInputTokens` 与独立 `subagentUsage`（说明子代理消耗未污染父水位）；
 *    - 使用 `OverlayFS` + `captureBaseSnapshot` + `mergeOverlay(base, overlay)`
 *      演示隔离写入的无冲突 diff 预览与冲突列表（审查合入前真实父层未被覆盖）。
 * 2. 真实模型段（经 `./shared/model.ts` gate：未配置模型凭证时打印指引并干净 exit 0）：
 *    - 运行一次只读 `research` 子代理排查并对比父用量与 `subagentUsage`。
 *
 * 运行：`pnpm example 14`
 */
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import {
  captureBaseSnapshot,
  createSession,
  defineAgent,
  defineSubagent,
  mergeOverlay,
  OverlayFS,
  READ_ONLY_TOOLS,
  RunkoFS,
} from "@runko/sdk";
import type { SubagentRefData } from "@runko/sdk";
import { resolveModel } from "./shared/model.ts";

interface PromptPart {
  type?: unknown;
  toolName?: unknown;
  text?: unknown;
}

interface PromptMessage {
  role: string;
  content: unknown;
}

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

function textStream(text: string, inputTokens: number, outputTokens = 24) {
  return simulateReadableStream({
    chunks: [
      { type: "stream-start" as const, warnings: [] },
      { type: "text-start" as const, id: "t1" },
      { type: "text-delta" as const, id: "t1", delta: text },
      { type: "text-end" as const, id: "t1" },
      {
        type: "finish" as const,
        finishReason: { unified: "stop" as const, raw: undefined },
        usage: usageWith(inputTokens, outputTokens),
      },
    ],
    initialDelayInMs: null,
    chunkDelayInMs: null,
  });
}

function toolCallsStream(
  calls: readonly { toolCallId: string; toolName: string; input: Record<string, unknown> }[],
  inputTokens: number,
  outputTokens = 32,
) {
  return simulateReadableStream({
    chunks: [
      { type: "stream-start" as const, warnings: [] },
      ...calls.map((call) => ({
        type: "tool-call" as const,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input: JSON.stringify(call.input),
      })),
      {
        type: "finish" as const,
        finishReason: { unified: "tool-calls" as const, raw: undefined },
        usage: usageWith(inputTokens, outputTokens),
      },
    ],
    initialDelayInMs: null,
    chunkDelayInMs: null,
  });
}

function extractText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((part: PromptPart) => (typeof part.text === "string" ? part.text : ""))
    .join("\n");
}

function hasToolResult(prompt: readonly PromptMessage[], toolName: string): boolean {
  return prompt.some(
    (msg) =>
      msg.role === "tool" &&
      Array.isArray(msg.content) &&
      msg.content.some(
        (part: PromptPart) => part.type === "tool-result" && part.toolName === toolName,
      ),
  );
}

function isParentPrompt(prompt: readonly PromptMessage[]): boolean {
  return prompt.some(
    (msg) => msg.role === "system" && extractText(msg.content).includes("<available_subagents>"),
  );
}

function findLastUserText(prompt: readonly PromptMessage[]): string {
  for (let i = prompt.length - 1; i >= 0; i -= 1) {
    const msg = prompt[i];
    if (msg?.role === "user") {
      return extractText(msg.content);
    }
  }
  return "";
}

async function demoParallelSpawn(): Promise<void> {
  console.log("--- 1. 确定性演示：同一步并行派发 2 个只读 spawn-agent 与用量隔离 ---\n");

  const fs = RunkoFS.fromMemory({
    "/src/api.ts": "export const apiTimeoutMs = 5000;\n",
    "/src/ui.ts": "export const pageSize = 20;\n",
  });

  const subagentRefs: SubagentRefData[] = [];
  const researcher = defineSubagent({
    name: "research",
    description: "只读检索指定文件并返回精炼结论",
    instructions: "你是只读排查子代理，先 read-file 再给出简短结论。",
    builtinTools: [...READ_ONLY_TOOLS],
    workspaceMode: "inherit",
    maxTurnsPerRun: 5,
  });

  const mockModel = new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      if (isParentPrompt(prompt)) {
        if (hasToolResult(prompt, "spawn-agent")) {
          return {
            stream: textStream(
              "汇总结果：API 超时为 5000ms（/src/api.ts），列表分页大小为 20（/src/ui.ts）。",
              260,
              28,
            ),
          };
        }
        return {
          stream: toolCallsStream(
            [
              {
                toolCallId: "spawn-api",
                toolName: "spawn-agent",
                input: { agent: "research", prompt: "排查 /src/api.ts 的超时配置" },
              },
              {
                toolCallId: "spawn-ui",
                toolName: "spawn-agent",
                input: { agent: "research", prompt: "排查 /src/ui.ts 的分页配置" },
              },
            ],
            220,
            40,
          ),
        };
      }

      const task = findLastUserText(prompt);
      const targetPath = task.includes("/src/api.ts") ? "/src/api.ts" : "/src/ui.ts";
      if (hasToolResult(prompt, "read-file")) {
        const conclusion =
          targetPath === "/src/api.ts"
            ? "/src/api.ts 导出 apiTimeoutMs = 5000。"
            : "/src/ui.ts 导出 pageSize = 20。";
        return { stream: textStream(conclusion, 1100, 18) };
      }
      return {
        stream: toolCallsStream(
          [
            {
              toolCallId: targetPath === "/src/api.ts" ? "read-api" : "read-ui",
              toolName: "read-file",
              input: { path: targetPath },
            },
          ],
          900,
          16,
        ),
      };
    },
  });

  const agent = defineAgent({
    model: mockModel,
    subagents: [researcher],
    subagentLimits: { maxDepth: 1, maxConcurrent: 4 },
  });

  const session = createSession(agent, { fs });
  const gen = session.stream("并行排查 /src/api.ts 与 /src/ui.ts 的关键常量");
  let step = await gen.next();
  while (!step.done) {
    if (step.value.type === "data-subagent-ref") {
      subagentRefs.push(step.value.data);
    }
    step = await gen.next();
  }

  const messages = session.toJSON().messages;
  const lastAssistant = [...messages]
    .reverse()
    .find((msg) => msg.role === "assistant");
  const metadata = lastAssistant?.metadata;

  console.log("最终回复:", step.value.finalResponse);
  console.log(
    "子代理终态引用:",
    subagentRefs
      .filter((ref) => ref.status !== "running")
      .map((ref) => ({
        callId: ref.callId,
        agentName: ref.agentName,
        status: ref.status,
        usage: ref.usage,
      })),
  );
  console.log("父消息 usage:", metadata?.usage);
  console.log("父消息 lastStepInputTokens:", metadata?.lastStepInputTokens);
  console.log("独立 subagentUsage:", metadata?.subagentUsage);
  console.log(
    "水位隔离检查:",
    metadata?.lastStepInputTokens === 260
      ? "通过（仅含父模型最后一步 260 input tokens，未被子代理 4000 input tokens 污染）"
      : `异常（lastStepInputTokens=${String(metadata?.lastStepInputTokens)}）`,
  );
}

async function demoOverlayMerge(): Promise<void> {
  console.log("\n--- 2. 确定性演示：OverlayFS 隔离写入 + mergeOverlay 无冲突 diff 与冲突预览 ---\n");

  const decoder = new TextDecoder();
  const base = RunkoFS.fromMemory({
    "/src/config.ts": "export const retries = 3;\n",
    "/src/shared.ts": "export const mode = 'v1';\n",
  });

  // 派发子代理前拍摄 base 快照，用于三方冲突检测。
  const baseSnapshot = await captureBaseSnapshot(base);
  const overlay = new OverlayFS(base);

  await overlay.writeFile("/src/feature.ts", "export const featureFlag = true;\n");
  await overlay.writeFile("/src/shared.ts", "export const mode = 'overlay';\n");

  // 模拟子代理运行期间父层并发改动同一文件，制造 modified_both 冲突。
  await base.writeFile("/src/shared.ts", "export const mode = 'parent';\n");

  const preview = await mergeOverlay(base, overlay, { baseSnapshot, dryRun: true });
  const baseHasFeatureBeforeApply = await base
    .stat("/src/feature.ts")
    .then(() => true)
    .catch(() => false);
  const baseSharedBeforeApply = decoder.decode(await base.readFile("/src/shared.ts")).trim();

  console.log(
    "dryRun 预览（无冲突待应用 diff）:",
    preview.applied.map((item) => ({ path: item.path, kind: item.kind })),
  );
  console.log("dryRun 预览（冲突列表）:", preview.conflicts);
  console.log("审查合入前 base 是否存在 /src/feature.ts:", baseHasFeatureBeforeApply);
  console.log("审查合入前 base /src/shared.ts 内容:", baseSharedBeforeApply);

  const merged = await mergeOverlay(base, overlay, { baseSnapshot });
  const baseFeatureAfterApply = decoder.decode(await base.readFile("/src/feature.ts")).trim();
  const baseSharedAfterApply = decoder.decode(await base.readFile("/src/shared.ts")).trim();

  console.log(
    "执行 mergeOverlay 后已应用路径:",
    merged.applied.map((item) => item.path),
  );
  console.log("执行 mergeOverlay 后仍保留的冲突:", merged.conflicts);
  console.log("合入后 base /src/feature.ts 内容:", baseFeatureAfterApply);
  console.log("合入后 base /src/shared.ts 仍保留父层版本:", baseSharedAfterApply);
}

async function modelDrivenSection(): Promise<void> {
  const model = resolveModel();

  console.log("\n--- 3. 真实模型演示：只读 research 子代理排查与用量对照 ---\n");

  const researcher = defineSubagent({
    name: "research",
    description: "只读排查文件并返回精炼结论与路径",
    instructions: "使用只读工具检查问题涉及的文件，用一两句话返回关键结论与路径。",
    builtinTools: [...READ_ONLY_TOOLS],
    workspaceMode: "inherit",
    maxTurnsPerRun: 6,
  });

  const agent = defineAgent({
    model,
    instructions: "涉及排查文件内容时，优先调用 spawn-agent 派发 research 子代理，再汇总结论。",
    subagents: [researcher],
    subagentLimits: { maxDepth: 1, maxConcurrent: 4 },
  });

  const session = createSession(agent, {
    fs: RunkoFS.fromMemory({
      "/src/app.ts": "export const appName = 'runko-demo';\nexport const port = 3000;\n",
      "/README.md": "# Runko Demo\nDefault port is 3000.\n",
    }),
  });

  const result = await session.send("请派发 research 子代理检查 /src/app.ts 和 /README.md 的端口配置并汇总。");
  const lastAssistant = [...session.toJSON().messages]
    .reverse()
    .find((msg) => msg.role === "assistant");

  console.log("最终回复:", result.finalResponse);
  console.log("父轮 usage:", lastAssistant?.metadata?.usage ?? result.usage);
  console.log("父轮 lastStepInputTokens:", lastAssistant?.metadata?.lastStepInputTokens);
  console.log("独立 subagentUsage:", lastAssistant?.metadata?.subagentUsage);
}

await demoParallelSpawn();
await demoOverlayMerge();
await modelDrivenSection();
