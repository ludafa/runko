import { describe, expect, it } from "vitest";
import { buildRehydrationBlock } from "../../src/compaction/rehydrate.js";
import { createSessionReadState } from "../../src/session.js";
import type { RunkoUIMessage } from "../../src/state.js";
import { createPlanStore } from "../../src/tools/builtin/update-plan.js";
import type { RunkoFS } from "../../src/types.js";

function createInMemoryFs(files: Record<string, { content: string; mtime: number }>): RunkoFS {
  const encoder = new TextEncoder();
  return {
    readFile: async (path) => {
      const entry = files[path];
      if (entry === undefined) {
        throw new Error(`Not found: ${path}`);
      }
      return encoder.encode(entry.content);
    },
    writeFile: async () => {},
    rm: async () => {},
    mkdir: async () => {},
    readdir: async () => [],
    stat: async (path) => {
      const entry = files[path];
      if (entry === undefined) {
        throw new Error(`Not found: ${path}`);
      }
      return { type: "file", mtime: entry.mtime, mimeType: "text/plain" };
    },
    glob: async () => Object.keys(files),
  };
}

function sampleMessages(): RunkoUIMessage[] {
  return [
    {
      id: "a1",
      role: "assistant",
      parts: [
        {
          type: "tool-load-skill",
          toolCallId: "sk1",
          state: "output-available",
          input: { name: "frontend-design" },
          output: "# skill body",
        },
        {
          type: "tool-read-file",
          toolCallId: "rf1",
          state: "output-available",
          input: { path: "/src/app.ts" },
          output: "export const a = 1;",
        },
        {
          type: "tool-edit-file",
          toolCallId: "ef1",
          state: "output-available",
          input: { path: "/src/missing.ts", old_string: "a", new_string: "b" },
          output: "ok",
        },
      ],
    },
  ];
}

describe("buildRehydrationBlock", () => {
  it("paths 模式补回 PlanStore、已加载 skill 与近期文件路径", async () => {
    const planStore = createPlanStore();
    planStore.setItems([
      { text: "实现压缩", completed: true },
      { text: "补充测试", completed: false },
    ]);
    const messages = sampleMessages();

    const block = await buildRehydrationBlock({
      summarizedMessages: messages,
      allMessages: messages,
      upToMessageId: "a1",
      planStore,
      config: { recentFiles: "paths" },
    });

    expect(block).toContain("[Active Plan]");
    expect(block).toContain("- [x] 实现压缩");
    expect(block).toContain("- [ ] 补充测试");
    expect(block).toContain("[Loaded Skills]");
    expect(block).toContain("- frontend-design");
    expect(block).toContain("[Recently Touched Files]");
    expect(block).toContain("- /src/missing.ts");
    expect(block).toContain("- /src/app.ts");
  });

  it("content 模式重读文件正文并同步刷新 readState，缺失文件降级为路径引用", async () => {
    const readState = createSessionReadState();
    const fs = createInMemoryFs({
      "/src/app.ts": { content: "export const a = 42;", mtime: 999 },
    });
    const messages = sampleMessages();

    const block = await buildRehydrationBlock({
      summarizedMessages: messages,
      allMessages: messages,
      upToMessageId: "a1",
      surface: { fs, readState },
      config: { recentFiles: "content" },
    });

    expect(block).toContain("export const a = 42;");
    expect(block).toContain("/src/missing.ts");
    expect(readState.get("/src/app.ts")).toBe(999);
    expect(readState.get("/src/missing.ts")).toBeUndefined();
  });
});
