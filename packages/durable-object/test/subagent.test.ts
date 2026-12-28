/**
 * Durable Object 子代理并发、挂起与丢通知自愈测试（真 workerd + 每对象独立 SQLite）：
 * - 构造父 DO 与 2 个子 DO，共享外部 `SubagentLinkStore` 与跨 DO `SubagentDispatcher`；
 * - 并发拉起 2 个子 DO 并验证各自独立 SQLite 并行执行；
 * - 父 DO `awaiting-subagent` 挂起无常驻 JS 定时器（可被平台回收）；
 * - 第一个子 DO 完工回调时父保持挂起，第二个完工回调后父恢复结清；
 * - 仍有活跃子 DO 时 `alarm()` 重设 watchdog alarm；
 * - 模拟丢通知 + 父 DO 被驱逐重建，`alarm()` 主动查 `subagents.listByParent` 自愈唤醒结清。
 */
import type { SubagentLink } from "@runko/agent";
import { foldById } from "@runko/agent";
import type { RunkoUIMessage } from "@runko/core";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import {
  clearSuppressedNotification,
  sharedSubagentStore,
  suppressChildNotification,
} from "./worker.js";

function subagentStub(conversationId: string): DurableObjectStub<import("./worker.js").SubagentObject> {
  return env.SUBAGENT.get(env.SUBAGENT.idFromName(conversationId));
}

async function waitForTwoChildren(parentId: string): Promise<[SubagentLink, SubagentLink]> {
  let found: SubagentLink[] = [];
  await vi.waitFor(async () => {
    found = await sharedSubagentStore.listByParent(parentId);
    expect(found).toHaveLength(2);
  });
  const first = found[0];
  const second = found[1];
  if (first === undefined || second === undefined) {
    throw new Error(`Expected two subagents for parent "${parentId}".`);
  }
  return [first, second];
}

async function waitUntilSuspended(
  stub: DurableObjectStub<import("./worker.js").SubagentObject>,
  conversationId: string,
): Promise<RunkoUIMessage> {
  let last: RunkoUIMessage | undefined;
  await vi.waitFor(async () => {
    await runInDurableObject(stub, async (instance) => {
      const folded = foldById(await instance.agent.runtime.readLedger(conversationId));
      last = folded.at(-1);
    });
    expect(last?.metadata?.status).toBe("suspended");
  });
  if (last === undefined) {
    throw new Error(`Expected "${conversationId}" to end suspended.`);
  }
  return last;
}

async function waitUntilIdleAndCompleted(
  stub: DurableObjectStub<import("./worker.js").SubagentObject>,
  conversationId: string,
): Promise<RunkoUIMessage> {
  let last: RunkoUIMessage | undefined;
  await vi.waitFor(async () => {
    let active = true;
    await runInDurableObject(stub, async (instance) => {
      active = (await instance.agent.runtime.getActivity(conversationId)).active;
      const folded = foldById(await instance.agent.runtime.readLedger(conversationId));
      last = folded.at(-1);
    });
    expect(active).toBe(false);
    expect(last?.metadata?.status).toBe("completed");
  });
  if (last === undefined) {
    throw new Error(`Expected "${conversationId}" to end completed.`);
  }
  return last;
}

async function readDistinctConversations(
  stub: DurableObjectStub<import("./worker.js").SubagentObject>,
): Promise<string[]> {
  let ids: string[] = [];
  await runInDurableObject(stub, (_instance, state) => {
    const rows = state.storage.sql
      .exec<{ conversation_id: string }>("SELECT DISTINCT conversation_id FROM agent_ledger")
      .toArray();
    ids = rows.map((row) => row.conversation_id);
  });
  return ids;
}

describe("Durable Object 子代理编排（真 workerd）", () => {
  it("并发拉起 2 个独立 SQLite 子 DO：首子完工保持挂起、有活跃子时 alarm 续设、次子完工后恢复结清", async () => {
    const parentId = `parent-do-${crypto.randomUUID()}`;
    const parentStub = subagentStub(parentId);

    expect(await parentStub.startParent(parentId, "launch two workers")).toBe("started");
    const [child1, child2] = await waitForTwoChildren(parentId);
    const child1Stub = subagentStub(child1.childConversationId);
    const child2Stub = subagentStub(child2.childConversationId);

    // 两个子 DO 均已真正进入各自 stream()，且在释放前同时处于运行态（并行执行）
    const [prompt1, prompt2] = await Promise.all([
      child1Stub.waitForChildStarted(child1.childConversationId),
      child2Stub.waitForChildStarted(child2.childConversationId),
    ]);
    expect([prompt1, prompt2].sort()).toEqual(["task-1", "task-2"]);
    expect((await sharedSubagentStore.get(child1.childConversationId))?.status).toBe("running");
    expect((await sharedSubagentStore.get(child2.childConversationId))?.status).toBe("running");

    // 三个 DO 各自持有独立的 SQLite 账本
    expect(await readDistinctConversations(parentStub)).toEqual([parentId]);
    expect(await readDistinctConversations(child1Stub)).toEqual([child1.childConversationId]);
    expect(await readDistinctConversations(child2Stub)).toEqual([child2.childConversationId]);

    // 父 DO 挂起在 awaiting-subagent 且无常驻 JS 定时器（可被平台回收）
    const suspendedMsg = await waitUntilSuspended(parentStub, parentId);
    expect(suspendedMsg.metadata?.suspended?.reason).toBe("awaiting-subagent");
    await evictDurableObject(parentStub);

    // 仍有活跃子 DO 时触发 alarm()：父保持挂起，且 watchdog alarm 被重设
    const beforeAlarm = Date.now();
    expect(await runDurableObjectAlarm(parentStub)).toBe(true);
    await runInDurableObject(parentStub, async (instance, state) => {
      const activity = await instance.agent.runtime.getActivity(parentId);
      expect(activity).toEqual({ active: true, local: false });
      const nextAlarm = await state.storage.getAlarm();
      expect(nextAlarm).not.toBeNull();
      expect(nextAlarm ?? 0).toBeGreaterThanOrEqual(beforeAlarm + 60_000);
      const last = foldById(await instance.agent.runtime.readLedger(parentId)).at(-1);
      expect(last?.metadata?.status).toBe("suspended");
    });

    // 释放第一个子 DO：完工回调 onSubagentSettled 后仍有第二个活跃子 DO，父保持挂起
    child1Stub.releaseChild(child1.childConversationId, "result from child-1");
    await waitUntilIdleAndCompleted(child1Stub, child1.childConversationId);
    await vi.waitFor(async () => {
      expect((await sharedSubagentStore.get(child1.childConversationId))?.status).toBe("completed");
    });
    expect((await sharedSubagentStore.get(child2.childConversationId))?.status).toBe("running");
    const stillSuspendedAfterFirst = await waitUntilSuspended(parentStub, parentId);
    expect(stillSuspendedAfterFirst.metadata?.suspended?.reason).toBe("awaiting-subagent");

    // 第一个子 DO 完工、第二个仍在跑时再次触发 alarm()，仍应重设 watchdog alarm
    const beforeSecondAlarm = Date.now();
    expect(await runDurableObjectAlarm(parentStub)).toBe(true);
    await runInDurableObject(parentStub, async (_instance, state) => {
      const nextAlarm = await state.storage.getAlarm();
      expect(nextAlarm).not.toBeNull();
      expect(nextAlarm ?? 0).toBeGreaterThanOrEqual(beforeSecondAlarm + 60_000);
    });

    // 释放第二个子 DO：完工回调 onSubagentSettled 后父恢复结清
    child2Stub.releaseChild(child2.childConversationId, "result from child-2");
    await waitUntilIdleAndCompleted(child2Stub, child2.childConversationId);
    const parentCompleted = await waitUntilIdleAndCompleted(parentStub, parentId);

    const waitPart = parentCompleted.parts.find(
      (part) => part.type === "tool-wait-agent" && part.toolCallId === "wait-1",
    );
    expect(waitPart).toMatchObject({ state: "output-available" });
    const serialized = JSON.stringify(parentCompleted.parts);
    expect(serialized).toContain("result from child-1");
    expect(serialized).toContain("result from child-2");

    // 父已结清后 alarm() 不再续设 watchdog
    expect(await runDurableObjectAlarm(parentStub)).toBe(true);
    await runInDurableObject(parentStub, async (_instance, state) => {
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("丢通知自愈：次子完工未调 RPC 且父 DO 被驱逐重建后，alarm() 主动查 listByParent 唤醒结清", async () => {
    const parentId = `parent-do-heal-${crypto.randomUUID()}`;
    const parentStub = subagentStub(parentId);

    expect(await parentStub.startParent(parentId, "launch two workers for heal")).toBe("started");
    const [child1, child2] = await waitForTwoChildren(parentId);
    const child1Stub = subagentStub(child1.childConversationId);
    const child2Stub = subagentStub(child2.childConversationId);

    await Promise.all([
      child1Stub.waitForChildStarted(child1.childConversationId),
      child2Stub.waitForChildStarted(child2.childConversationId),
    ]);
    await waitUntilSuspended(parentStub, parentId);

    // 记录驱逐前的父 DO 实例代数
    let generationBefore = 0;
    await runInDurableObject(parentStub, (instance) => {
      generationBefore = instance.generation;
    });

    // 首子正常完工回调，父保持挂起
    child1Stub.releaseChild(child1.childConversationId, "heal-child-1");
    await waitUntilIdleAndCompleted(child1Stub, child1.childConversationId);
    await vi.waitFor(async () => {
      expect((await sharedSubagentStore.get(child1.childConversationId))?.status).toBe("completed");
    });
    await waitUntilSuspended(parentStub, parentId);

    // 次子完工但丢弃 RPC 回调
    suppressChildNotification(child2.childConversationId);
    try {
      child2Stub.releaseChild(child2.childConversationId, "heal-child-2");
      await waitUntilIdleAndCompleted(child2Stub, child2.childConversationId);
      await vi.waitFor(async () => {
        expect((await sharedSubagentStore.get(child2.childConversationId))?.status).toBe("completed");
      });

      // 因未收到 RPC 通知，父 DO 仍停留在 suspended
      const stillSuspended = await waitUntilSuspended(parentStub, parentId);
      expect(stillSuspended.metadata?.suspended?.reason).toBe("awaiting-subagent");

      // 驱逐父 DO，再仅靠 alarm() 唤醒全新实例
      await evictDurableObject(parentStub);
      expect(await runDurableObjectAlarm(parentStub)).toBe(true);

      let generationAfter = 0;
      await runInDurableObject(parentStub, (instance) => {
        generationAfter = instance.generation;
      });
      expect(generationAfter).toBe(generationBefore + 1);

      const healedParent = await waitUntilIdleAndCompleted(parentStub, parentId);
      const waitPart = healedParent.parts.find(
        (part) => part.type === "tool-wait-agent" && part.toolCallId === "wait-1",
      );
      expect(waitPart).toMatchObject({ state: "output-available" });
      const serialized = JSON.stringify(healedParent.parts);
      expect(serialized).toContain("heal-child-1");
      expect(serialized).toContain("heal-child-2");

      // 自愈结清后再触发 alarm()，不再续设 watchdog
      expect(await runDurableObjectAlarm(parentStub)).toBe(true);
      await runInDurableObject(parentStub, async (_instance, state) => {
        expect(await state.storage.getAlarm()).toBeNull();
      });
    } finally {
      clearSuppressedNotification(child2.childConversationId);
    }
  });
});
