/**
 * `@runko/sdk` 默认 `createChildSession` 装配测试：
 * 验证子代理 `builtinTools: READ_ONLY_TOOLS` 裁剪、`workspaceMode: "overlay"` 不改父 `MemoryFS`，
 * 以及父 `agent.tools` 自定义同名工具在子会话里得到保留。
 */
import { describe, expect, it } from "vitest";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import { READ_ONLY_TOOLS, createSession, defineAgent, defineSubagent, defineTool } from "../src/index.js";
import { drainStream, stopChunk, toolCallChunk, toolCallItems } from "./helpers.js";

function toolNamesOf(call: MockLanguageModelV4["doStreamCalls"][number] | undefined): string[] {
  return (call?.tools ?? []).map((tool) => tool.name).sort();
}

describe("sdk default createChildSession", () => {
  it("applies READ_ONLY_TOOLS trimming, isolates overlay writes from parent MemoryFS, and preserves parent custom tool overrides", async () => {
    const customReadFileCalls: string[] = [];
    const customReadFile = defineTool({
      description: "custom parent read-file override",
      inputSchema: z.object({ path: z.string() }),
      execute: ({ path }) => {
        customReadFileCalls.push(path);
        return `CUSTOM_READ:${path}`;
      },
    });
    const customEcho = defineTool({
      description: "custom parent helper tool",
      inputSchema: z.object({ value: z.string() }),
      execute: ({ value }) => `ECHO:${value}`,
    });

    const readerModel = new MockLanguageModelV4({
      doStream: [
        toolCallChunk("r1", "read-file", { path: "/seed.txt" }),
        toolCallChunk("r2", "custom-echo", { value: "ok" }),
        stopChunk("reader done"),
      ],
    });
    const reader = defineSubagent({
      name: "reader",
      description: "read-only inspector",
      model: readerModel,
      builtinTools: [...READ_ONLY_TOOLS],
    });

    const writerModel = new MockLanguageModelV4({
      doStream: [
        toolCallChunk("w1", "write-file", { path: "/seed.txt", content: "overlay-modified" }),
        toolCallChunk("w2", "write-file", { path: "/child-only.txt", content: "child-created" }),
        stopChunk("writer done"),
      ],
    });
    const writer = defineSubagent({
      name: "writer",
      description: "writes inside an overlay",
      model: writerModel,
      workspaceMode: "overlay",
    });

    const parentModel = new MockLanguageModelV4({
      doStream: [
        toolCallChunk("p_reader", "spawn-agent", { agent: "reader", prompt: "inspect" }),
        toolCallChunk("p_writer", "spawn-agent", { agent: "writer", prompt: "edit" }),
        stopChunk("parent finished"),
      ],
    });

    const session = createSession(
      defineAgent({
        model: parentModel,
        tools: {
          "read-file": customReadFile,
          "custom-echo": customEcho,
        },
        subagents: [reader, writer],
      }),
    );

    await session.fs.writeFile("/seed.txt", "parent-seed");
    await drainStream(session.stream("run reader and writer"));

    // 子代理裁剪为只读工具集后，不得再暴露默认写工具或 update-plan；父 agent.tools 的同名覆盖与自定义工具保留。
    expect(toolNamesOf(readerModel.doStreamCalls[0])).toEqual([
      "custom-echo",
      "glob",
      "grep",
      "list-dir",
      "read-file",
    ]);
    expect(customReadFileCalls).toEqual(["/seed.txt"]);

    // workspaceMode: "overlay" 写操作不得污染父 MemoryFS。
    const parentSeed = new TextDecoder().decode(await session.fs.readFile("/seed.txt"));
    expect(parentSeed).toBe("parent-seed");
    await expect(session.fs.stat("/child-only.txt")).rejects.toThrow();

    const parentCalls = toolCallItems(session.toJSON().messages);
    expect(parentCalls.map((call) => call.state)).toEqual(["output-available", "output-available"]);
    expect(parentCalls[0]?.output).toMatchObject({ status: "completed", summary: "reader done" });
    expect(parentCalls[1]?.output).toMatchObject({ status: "completed", summary: "writer done" });
  });
});
