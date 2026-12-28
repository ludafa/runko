import { describe, expect, it } from "vitest";
import { runkoMessageMetadataSchema } from "../src/state.js";
import type { RunkoChunk, RunkoDataParts, RunkoMessageMetadata } from "../src/state.js";
import type { RunkoError, Usage } from "../src/events.js";

/**
 * 编译期穷尽性断言：对 RunkoChunk / RunkoDataParts / RunkoMessageMetadata 做穷尽检查，
 * 漏一个成员就编译失败。只要下面任一 switch 漏了一个变体，
 * default 分支里的实参类型就不再是 never，`pnpm typecheck` 直接编译失败。
 */
function assertNever(x: never): never {
  throw new Error(`unreachable variant: ${JSON.stringify(x)}`);
}

/** 穷尽 `RunkoChunk`（ai 的 `UIMessageChunk` 词汇表，对 `RunkoUIMessage` 实例化）的全部 35 个 `type` 判别值。 */
function describeChunk(chunk: RunkoChunk): string {
  switch (chunk.type) {
    case "text-start":
      return `text-start:${chunk.id}`;
    case "text-delta":
      return `text-delta:${chunk.id}:${chunk.delta}`;
    case "text-end":
      return `text-end:${chunk.id}`;
    case "reasoning-start":
      return `reasoning-start:${chunk.id}`;
    case "reasoning-delta":
      return `reasoning-delta:${chunk.id}:${chunk.delta}`;
    case "reasoning-end":
      return `reasoning-end:${chunk.id}`;
    case "custom":
      return `custom:${chunk.kind}`;
    case "error":
      return `error:${chunk.errorText}`;
    case "tool-input-available":
      return `tool-input-available:${chunk.toolCallId}:${chunk.toolName}`;
    case "tool-input-error":
      return `tool-input-error:${chunk.toolCallId}:${chunk.errorText}`;
    case "tool-approval-request":
      return `tool-approval-request:${chunk.approvalId}:${chunk.toolCallId}`;
    case "tool-approval-response":
      return `tool-approval-response:${chunk.approvalId}:${String(chunk.approved)}`;
    case "tool-output-available":
      return `tool-output-available:${chunk.toolCallId}`;
    case "tool-output-error":
      return `tool-output-error:${chunk.toolCallId}:${chunk.errorText}`;
    case "tool-output-denied":
      return `tool-output-denied:${chunk.toolCallId}`;
    case "tool-input-start":
      return `tool-input-start:${chunk.toolCallId}:${chunk.toolName}`;
    case "tool-input-delta":
      return `tool-input-delta:${chunk.toolCallId}:${chunk.inputTextDelta}`;
    case "source-url":
      return `source-url:${chunk.sourceId}`;
    case "source-document":
      return `source-document:${chunk.sourceId}`;
    case "file":
      return `file:${chunk.url}`;
    case "reasoning-file":
      return `reasoning-file:${chunk.url}`;
    case "data-file-change":
      return `data-file-change:${chunk.data.changes.length}`;
    case "data-plan-update":
      return `data-plan-update:${chunk.data.items.length}`;
    case "data-error":
      return `data-error:${chunk.data.message}`;
    case "data-tool-progress":
      return `data-tool-progress:${chunk.data.toolCallId}:${chunk.data.text}:transient=${String(chunk.transient)}`;
    case "data-tool-timing":
      return `data-tool-timing:${chunk.data.toolCallId}:${String(chunk.data.completedAt !== undefined)}`;
    case "data-compaction-status":
      return `data-compaction-status:${chunk.data.compactionId}:${chunk.data.phase}:${chunk.data.trigger}:transient=${String(chunk.transient)}`;
    case "data-subagent-progress":
      return `data-subagent-progress:${chunk.data.childConversationId}:${chunk.data.phase}:${chunk.data.agentName}:transient=${String(chunk.transient)}`;
    case "data-subagent-ref":
      return `data-subagent-ref:${chunk.data.childConversationId}:${chunk.data.status}:${chunk.data.agentName}`;
    case "start-step":
      return "start-step";
    case "finish-step":
      return "finish-step";
    case "start":
      return `start:${chunk.messageId ?? ""}`;
    case "finish":
      return `finish:${chunk.finishReason ?? ""}`;
    case "abort":
      return `abort:${chunk.reason ?? ""}`;
    case "message-metadata":
      return `message-metadata:${chunk.messageMetadata.status ?? ""}`;
    default:
      return assertNever(chunk);
  }
}

describe("RunkoChunk", () => {
  it("covers all 35 UIMessageChunk variants exhaustively (docs/logic/orchestration/tech/single-ledger.md §5-2)", () => {
    const chunks: RunkoChunk[] = [
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "hi" },
      { type: "text-end", id: "t1" },
      { type: "reasoning-start", id: "r1" },
      { type: "reasoning-delta", id: "r1", delta: "thinking" },
      { type: "reasoning-end", id: "r1" },
      { type: "custom", kind: "provider.thing" },
      { type: "error", errorText: "boom" },
      { type: "tool-input-available", toolCallId: "call_1", toolName: "bash", input: { command: "ls" } },
      { type: "tool-input-error", toolCallId: "call_2", toolName: "bash", input: null, errorText: "malformed" },
      { type: "tool-approval-request", approvalId: "call_3", toolCallId: "call_3" },
      { type: "tool-approval-response", approvalId: "call_3", approved: false, reason: "denied by policy" },
      { type: "tool-output-available", toolCallId: "call_1", output: "ok" },
      { type: "tool-output-error", toolCallId: "call_4", errorText: "failed" },
      { type: "tool-output-denied", toolCallId: "call_3" },
      { type: "tool-input-start", toolCallId: "call_5", toolName: "read-file" },
      { type: "tool-input-delta", toolCallId: "call_5", inputTextDelta: '{"path":' },
      { type: "source-url", sourceId: "src_1", url: "https://example.com" },
      { type: "source-document", sourceId: "src_2", mediaType: "application/pdf", title: "doc" },
      { type: "file", url: "data:text/plain;base64,aGk=", mediaType: "text/plain" },
      { type: "reasoning-file", url: "data:text/plain;base64,aGk=", mediaType: "text/plain" },
      { type: "data-file-change", id: "fc_1", data: { changes: [{ path: "a.txt", kind: "add" }] } },
      { type: "data-plan-update", id: "plan-update", data: { items: [{ text: "step 1", completed: true }] } },
      { type: "data-error", id: "err_1", data: { message: "non-fatal" } },
      {
        type: "data-tool-progress",
        id: "call_5",
        data: { toolCallId: "call_5", text: "50%" },
        transient: true,
      },
      { type: "data-tool-timing", id: "call_1", data: { toolCallId: "call_1", startedAt: 1_700_000_000_000, completedAt: 1_700_000_000_500 } },
      {
        type: "data-compaction-status",
        id: "cmp_1",
        data: { compactionId: "cmp_1", phase: "started", trigger: "auto" },
        transient: true,
      },
      {
        type: "data-subagent-progress",
        id: "child_1",
        data: {
          callId: "call_sub_1",
          childConversationId: "child_1",
          agentName: "researcher",
          phase: "running",
          text: "reading files",
        },
        transient: true,
      },
      {
        type: "data-subagent-ref",
        id: "child_1",
        data: {
          callId: "call_sub_1",
          childConversationId: "child_1",
          agentName: "researcher",
          status: "completed",
          durationMs: 42,
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        },
      },
      { type: "start-step" },
      { type: "finish-step" },
      { type: "start", messageId: "msg_1" },
      { type: "finish", finishReason: "stop" },
      { type: "abort", reason: "signal aborted" },
      { type: "message-metadata", messageMetadata: { turn: 1, status: "completed" } },
    ];

    expect(chunks.map(describeChunk)).toEqual([
      "text-start:t1",
      "text-delta:t1:hi",
      "text-end:t1",
      "reasoning-start:r1",
      "reasoning-delta:r1:thinking",
      "reasoning-end:r1",
      "custom:provider.thing",
      "error:boom",
      "tool-input-available:call_1:bash",
      "tool-input-error:call_2:malformed",
      "tool-approval-request:call_3:call_3",
      "tool-approval-response:call_3:false",
      "tool-output-available:call_1",
      "tool-output-error:call_4:failed",
      "tool-output-denied:call_3",
      "tool-input-start:call_5:read-file",
      'tool-input-delta:call_5:{"path":',
      "source-url:src_1",
      "source-document:src_2",
      "file:data:text/plain;base64,aGk=",
      "reasoning-file:data:text/plain;base64,aGk=",
      "data-file-change:1",
      "data-plan-update:1",
      "data-error:non-fatal",
      "data-tool-progress:call_5:50%:transient=true",
      "data-tool-timing:call_1:true",
      "data-compaction-status:cmp_1:started:auto:transient=true",
      "data-subagent-progress:child_1:running:researcher:transient=true",
      "data-subagent-ref:child_1:completed:researcher",
      "start-step",
      "finish-step",
      "start:msg_1",
      "finish:stop",
      "abort:signal aborted",
      "message-metadata:completed",
    ]);
  });
});

/**
 * 穷尽 `RunkoDataParts` 的全部八个 data 部件名（docs/logic/orchestration/tech/single-ledger.md
 * §3.2：`tool-progress`、`compaction-status`、`subagent-progress` 是 transient；
 * `tool-timing`、`subagent-ref` 是持久部件——见 state.ts 头注释）。
 */
function describeDataPartName(name: keyof RunkoDataParts): string {
  switch (name) {
    case "file-change":
      return "file-change";
    case "plan-update":
      return "plan-update";
    case "error":
      return "error";
    case "tool-progress":
      return "tool-progress";
    case "tool-timing":
      return "tool-timing";
    case "compaction-status":
      return "compaction-status";
    case "subagent-progress":
      return "subagent-progress";
    case "subagent-ref":
      return "subagent-ref";
    default:
      return assertNever(name);
  }
}

describe("RunkoDataParts", () => {
  it("covers all eight data part names exhaustively", () => {
    const names: (keyof RunkoDataParts)[] = [
      "file-change",
      "plan-update",
      "error",
      "tool-progress",
      "tool-timing",
      "compaction-status",
      "subagent-progress",
      "subagent-ref",
    ];
    expect(names.map(describeDataPartName)).toEqual([
      "file-change",
      "plan-update",
      "error",
      "tool-progress",
      "tool-timing",
      "compaction-status",
      "subagent-progress",
      "subagent-ref",
    ]);
  });
});

/**
 * 穷尽 `RunkoMessageMetadata.status` 的五态（`interrupted` 对应 `RunkoError.code === "aborted"`，
 * loop.ts 的 `statusForError`）。
 *
 * `suspended` 是[挂起](../../../docs/terms.md)的收尾态，`handed-over` 是[已交权](../../../docs/terms.md)的收尾态。
 * 界面要为每一态都备好渲染分支，这条穷尽性测试保证谁都别被遗漏。
 */
function describeStatus(status: NonNullable<RunkoMessageMetadata["status"]>): string {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "interrupted":
      return "interrupted";
    case "suspended":
      return "suspended";
    case "handed-over":
      return "handed-over";
    default:
      return assertNever(status);
  }
}

describe("RunkoMessageMetadata.status", () => {
  it("covers completed/failed/interrupted/suspended/handed-over exhaustively", () => {
    const statuses: NonNullable<RunkoMessageMetadata["status"]>[] = [
      "completed",
      "failed",
      "interrupted",
      "suspended",
      "handed-over",
    ];
    expect(statuses.map(describeStatus)).toEqual(["completed", "failed", "interrupted", "suspended", "handed-over"]);
  });

  it("schema 也认 handed-over 与 handedOver 字段", () => {
    expect(runkoMessageMetadataSchema.safeParse({ status: "handed-over", handedOver: { callIds: ["c1"] } }).success).toBe(true);
  });

  it("schema 也认 suspended（类型与 zod 两处不能漂）", () => {
    expect(runkoMessageMetadataSchema.safeParse({ status: "suspended" }).success).toBe(true);
    expect(runkoMessageMetadataSchema.safeParse({ status: "nope" }).success).toBe(false);
  });
});

/** 穷尽 `RunkoError.code` 的五个错误码。 */
function describeErrorCode(code: RunkoError["code"]): string {
  switch (code) {
    case "max_turns":
      return "max_turns";
    case "context_overflow":
      return "context_overflow";
    case "provider_error":
      return "provider_error";
    case "aborted":
      return "aborted";
    case "internal_error":
      return "internal_error";
    default:
      return assertNever(code);
  }
}

describe("RunkoError.code", () => {
  it("only allows the five defined error codes", () => {
    const codes: RunkoError["code"][] = ["max_turns", "context_overflow", "provider_error", "aborted", "internal_error"];
    expect(codes.map(describeErrorCode)).toEqual(["max_turns", "context_overflow", "provider_error", "aborted", "internal_error"]);
  });
});

describe("Usage", () => {
  it("allows every token field to be absent", () => {
    const usage: Usage = {};
    expect(usage.totalTokens).toBeUndefined();
  });
});
