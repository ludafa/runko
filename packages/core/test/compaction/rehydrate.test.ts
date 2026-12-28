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

  it("listActiveSubagents 返回活跃项时在末尾追加 [Active subagents] 清单", async () => {
    const planStore = createPlanStore();
    planStore.setItems([{ text: "汇总子任务", completed: false }]);
    const messages = sampleMessages();

    const block = await buildRehydrationBlock({
      summarizedMessages: messages,
      allMessages: messages,
      upToMessageId: "a1",
      planStore,
      surface: {
        fs: createInMemoryFs({}),
        listActiveSubagents: () =>
          Promise.resolve([
            { agentId: "child-1", agentName: "explorer", status: "running" },
            { agentId: "child-2", agentName: "reviewer", status: "awaiting-parent" },
          ]),
      },
      config: { recentFiles: "paths" },
    });

    const filesIdx = block.indexOf("[Recently Touched Files]");
    const subagentsIdx = block.indexOf("[Active subagents]");
    expect(filesIdx).toBeGreaterThanOrEqual(0);
    expect(subagentsIdx).toBeGreaterThan(filesIdx);
    expect(block).toContain("- child-1 (explorer): running");
    expect(block).toContain("- child-2 (reviewer): awaiting-parent");
    expect(block).toContain("wait-agent");
    expect(block).toContain("message-agent");
  });

  it("listActiveSubagents 返回空数组时不追加任何字符", async () => {
    const planStore = createPlanStore();
    planStore.setItems([{ text: "仅计划", completed: false }]);
    const messages = sampleMessages();

    const withoutCallback = await buildRehydrationBlock({
      summarizedMessages: messages,
      allMessages: messages,
      upToMessageId: "a1",
      planStore,
      surface: { fs: createInMemoryFs({}) },
      config: { recentFiles: "paths" },
    });
    const withEmptyCallback = await buildRehydrationBlock({
      summarizedMessages: messages,
      allMessages: messages,
      upToMessageId: "a1",
      planStore,
      surface: {
        fs: createInMemoryFs({}),
        listActiveSubagents: () => Promise.resolve([]),
      },
      config: { recentFiles: "paths" },
    });
    const emptyOnly = await buildRehydrationBlock({
      summarizedMessages: [],
      allMessages: [],
      upToMessageId: "none",
      surface: {
        fs: createInMemoryFs({}),
        listActiveSubagents: () => Promise.resolve([]),
      },
    });

    expect(withEmptyCallback).toBe(withoutCallback);
    expect(withEmptyCallback).not.toContain("[Active subagents]");
    expect(emptyOnly).toBe("");
  });

  it("listActiveSubagents 超过 20 条时按上限 20 截断", async () => {
    const items = Array.from({ length: 25 }, (_, i) => ({
      agentId: `child-${String(i + 1)}`,
      agentName: "worker",
      status: i < 2 ? "running" : "completed",
    }));

    const block = await buildRehydrationBlock({
      summarizedMessages: [],
      allMessages: [],
      upToMessageId: "none",
      surface: {
        fs: createInMemoryFs({}),
        listActiveSubagents: () => Promise.resolve(items),
      },
    });

    const lines = block.split("\n").filter((line) => line.startsWith("- child-"));
    expect(lines).toHaveLength(20);
    expect(block).toContain("- child-1 (worker): running");
    expect(block).toContain("- child-20 (worker): completed");
    expect(block).not.toContain("- child-21 (worker):");
    expect(block).not.toContain("- child-25 (worker):");
  });

  it("listActiveSubagents 抛错时不阻塞且保留其余水合段", async () => {
    const planStore = createPlanStore();
    planStore.setItems([{ text: "保持水合", completed: false }]);
    const messages = sampleMessages();

    const block = await buildRehydrationBlock({
      summarizedMessages: messages,
      allMessages: messages,
      upToMessageId: "a1",
      planStore,
      surface: {
        fs: createInMemoryFs({}),
        listActiveSubagents: () => Promise.reject(new Error("store unavailable")),
      },
      config: { recentFiles: "paths" },
    });

    expect(block).toContain("[Active Plan]");
    expect(block).toContain("[Loaded Skills]");
    expect(block).toContain("[Recently Touched Files]");
    expect(block).not.toContain("[Active subagents]");
  });
});
