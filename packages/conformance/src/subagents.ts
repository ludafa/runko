/**
 * **[子代理](../../../docs/terms.md)父子会话关联记录的一致性套件。**
 *
 * 语义见 `@runko/agent` 的 `SubagentLinkStore` 接口注释：
 * - `create` 幂等不覆盖；
 * - `updateStatus` 在行不存在时返回 `false`，相同值或空 patch `{}` 返回 `true`；
 * - `"escalation" in patch && patch.escalation === undefined` 彻底清空键，省略则保留原值；
 * - `getByParentCall` / `getMany` / `listByParent` / `listActiveByParent` 均按 `createdAt` 升序；
 * - 活跃态仅含 `running | awaiting-human | awaiting-parent`；
 * - `countActiveByRoot` 按整棵会话树（`rootConversationId`）计总；
 * - `deleteByParent` 仅删直接 `parentConversationId` 行且幂等。
 */
import type { SubagentEscalation, SubagentLink, SubagentStatus } from "@runko/agent";

import * as assert from "./assert.js";
import type { ConformanceCase, SubagentLinkConformanceSetup } from "./types.js";

function makeLink(overrides: Partial<SubagentLink> = {}): SubagentLink {
  return {
    childConversationId: "child-1",
    parentConversationId: "parent-1",
    rootConversationId: "root-1",
    parentCallId: "call-1",
    agentName: "researcher",
    depth: 1,
    status: "running",
    createdAt: 1000,
    ...overrides,
  };
}

function makeEscalation(overrides: Partial<SubagentEscalation> = {}): SubagentEscalation {
  return {
    childCallId: "ask-1",
    question: "是否继续执行？",
    options: ["继续", "取消"],
    requestedAt: 1100,
    ...overrides,
  };
}

export const subagentLinkCases: readonly ConformanceCase<SubagentLinkConformanceSetup>[] = [
  {
    name: "create 幂等——重复登记不报错、不覆盖已有行",
    async run(setup) {
      const original = makeLink({
        escalation: makeEscalation(),
        usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30, cachedInputTokens: 4 },
        summary: "初始摘要",
        createdAt: 1000,
        settledAt: 1500,
      });
      await setup.subagents.create(original);

      await setup.subagents.create({
        childConversationId: "child-1",
        parentConversationId: "parent-other",
        rootConversationId: "root-other",
        parentCallId: "call-other",
        agentName: "overwritten",
        depth: 9,
        status: "completed",
        escalation: makeEscalation({ childCallId: "ask-2", question: "覆盖？", requestedAt: 9999 }),
        usage: { inputTokens: 999, outputTokens: 999, totalTokens: 1998, cachedInputTokens: 999 },
        summary: "不应覆盖",
        createdAt: 9999,
        settledAt: 9999,
      });

      const got = await setup.subagents.get("child-1");
      assert.equal(got, original, "重复 create 不该覆盖首次写入的记录");
    },
  },
  {
    name: "create 幂等——首次缺省可选字段后，重复登记不得回填",
    async run(setup) {
      const minimal = makeLink({ childConversationId: "child-min" });
      await setup.subagents.create(minimal);
      await setup.subagents.create(
        makeLink({
          childConversationId: "child-min",
          escalation: makeEscalation(),
          usage: { inputTokens: 5, outputTokens: 6, totalTokens: 11 },
          summary: "不应回填",
          settledAt: 2000,
        }),
      );

      const got = await setup.subagents.get("child-min");
      assert.defined(got);
      assert.same("escalation" in got, false);
      assert.same("usage" in got, false);
      assert.same("summary" in got, false);
      assert.same("settledAt" in got, false);
    },
  },
  {
    name: "get 对不存在的行返回 undefined，不抛",
    async run(setup) {
      assert.isUndefined(await setup.subagents.get("missing-child"));
    },
  },
  {
    name: "updateStatus 对不存在的行返回 false，不抛",
    async run(setup) {
      assert.same(await setup.subagents.updateStatus("missing-child", { status: "completed" }), false);
      assert.same(await setup.subagents.updateStatus("missing-child", {}), false);
      assert.same(await setup.subagents.updateStatus("missing-child", { escalation: undefined }), false);
    },
  },
  {
    name: "updateStatus 相同值与空 patch 均返回 true，且不改动已有字段",
    async run(setup) {
      const original = makeLink({
        escalation: makeEscalation(),
        usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20, cachedInputTokens: 2 },
        summary: "保持不变",
        settledAt: 1800,
      });
      await setup.subagents.create(original);

      assert.same(
        await setup.subagents.updateStatus("child-1", {
          status: "running",
          summary: "保持不变",
          settledAt: 1800,
        }),
        true,
        "值未变化时 updateStatus 也应返回 true",
      );
      assert.same(await setup.subagents.updateStatus("child-1", {}), true, "空 patch 应返回 true");
      assert.same(
        await setup.subagents.updateStatus("child-1", {
          status: undefined,
          usage: undefined,
          summary: undefined,
          settledAt: undefined,
        }),
        true,
        "未包含 escalation 键的 undefined 字段应保持原值并返回 true",
      );

      assert.equal(await setup.subagents.get("child-1"), original);
    },
  },
  {
    name: "updateStatus 传 { escalation: undefined } 彻底清空，省略 escalation 保留原值",
    async run(setup) {
      const escalation = makeEscalation();
      await setup.subagents.create(makeLink({ escalation }));

      assert.same(await setup.subagents.updateStatus("child-1", { status: "awaiting-human" }), true);
      const afterStatus = await setup.subagents.get("child-1");
      assert.defined(afterStatus);
      assert.same(afterStatus.status, "awaiting-human");
      assert.equal(afterStatus.escalation, escalation, "省略 escalation 应保留原值");

      const nextUsage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
      assert.same(await setup.subagents.updateStatus("child-1", { status: "running", usage: nextUsage }), true);
      const afterUsage = await setup.subagents.get("child-1");
      assert.defined(afterUsage);
      assert.equal(afterUsage.escalation, escalation, "更新其他字段且省略 escalation 仍应保留原值");
      assert.equal(afterUsage.usage, nextUsage);

      assert.same(await setup.subagents.updateStatus("child-1", { escalation: undefined }), true);
      const afterClear = await setup.subagents.get("child-1");
      assert.defined(afterClear);
      assert.same("escalation" in afterClear, false, "传 { escalation: undefined } 后读回不应存在 escalation 键");
      assert.same(afterClear.status, "running");
      assert.equal(afterClear.usage, nextUsage);

      assert.same(await setup.subagents.updateStatus("child-1", { escalation: undefined }), true);
      const afterClearAgain = await setup.subagents.get("child-1");
      assert.defined(afterClearAgain);
      assert.same("escalation" in afterClearAgain, false);
    },
  },
  {
    name: "可选字段归一化——缺席时键不出现而非值为 undefined",
    async run(setup) {
      await setup.subagents.create(makeLink({ childConversationId: "child-absent" }));
      const absent = await setup.subagents.get("child-absent");
      assert.defined(absent);
      assert.same("escalation" in absent, false);
      assert.same("usage" in absent, false);
      assert.same("summary" in absent, false);
      assert.same("settledAt" in absent, false);

      await setup.subagents.create(
        makeLink({
          childConversationId: "child-partial",
          escalation: { childCallId: "ask-no-opts", question: "问题", requestedAt: 1200 },
          usage: { inputTokens: 12, cachedInputTokens: undefined },
        }),
      );
      const partial = await setup.subagents.get("child-partial");
      assert.defined(partial);
      assert.defined(partial.escalation);
      assert.same("options" in partial.escalation, false, "缺省 options 不应序列化出 options 键");
      assert.defined(partial.usage);
      assert.same("cachedInputTokens" in partial.usage, false, "undefined 的 cachedInputTokens 不应变成 null 或保留键");
      assert.same(partial.usage.inputTokens, 12);
    },
  },
  {
    name: "零值与空值原样保留（cachedInputTokens: 0、summary: \"\"、escalation.options: []）",
    async run(setup) {
      const zeroLink = makeLink({
        childConversationId: "child-zero",
        depth: 0,
        createdAt: 0,
        settledAt: 0,
        summary: "",
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: 0 },
        escalation: { childCallId: "ask-empty", question: "", options: [], requestedAt: 0 },
      });
      await setup.subagents.create(zeroLink);

      const got = await setup.subagents.get("child-zero");
      assert.defined(got);
      assert.same(got.depth, 0);
      assert.same(got.createdAt, 0);
      assert.same("settledAt" in got, true);
      assert.same(got.settledAt, 0);
      assert.same("summary" in got, true);
      assert.same(got.summary, "");
      assert.defined(got.usage);
      assert.same("cachedInputTokens" in got.usage, true);
      assert.equal(got.usage, { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: 0 });
      assert.defined(got.escalation);
      assert.same("options" in got.escalation, true);
      assert.equal(got.escalation, { childCallId: "ask-empty", question: "", options: [], requestedAt: 0 });

      await setup.subagents.create(makeLink({ childConversationId: "child-zero-patch" }));
      assert.same(
        await setup.subagents.updateStatus("child-zero-patch", {
          summary: "",
          settledAt: 0,
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: 0 },
          escalation: { childCallId: "ask-p", question: "", options: [], requestedAt: 0 },
        }),
        true,
      );
      const patched = await setup.subagents.get("child-zero-patch");
      assert.defined(patched);
      assert.same("summary" in patched, true);
      assert.same(patched.summary, "");
      assert.same("settledAt" in patched, true);
      assert.same(patched.settledAt, 0);
      assert.equal(patched.usage, { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: 0 });
      assert.equal(patched.escalation, { childCallId: "ask-p", question: "", options: [], requestedAt: 0 });
    },
  },
  {
    name: "getMany 处理空数组、重复 ID 去重、不存在静默忽略并按 createdAt 升序",
    async run(setup) {
      assert.equal(await setup.subagents.getMany([]), []);

      await setup.subagents.create(makeLink({ childConversationId: "c-300", createdAt: 300 }));
      await setup.subagents.create(makeLink({ childConversationId: "c-100", createdAt: 100 }));
      await setup.subagents.create(makeLink({ childConversationId: "c-200", createdAt: 200 }));

      assert.equal(await setup.subagents.getMany(["ghost-1", "ghost-2"]), []);

      const got = await setup.subagents.getMany(["ghost-1", "c-300", "c-100", "c-300", "ghost-2", "c-200", "c-100"]);
      assert.equal(
        got.map((link) => link.childConversationId),
        ["c-100", "c-200", "c-300"],
      );
    },
  },
  {
    name: "getByParentCall 按 parentConversationId + parentCallId 过滤并按 createdAt 升序",
    async run(setup) {
      await setup.subagents.create(
        makeLink({ childConversationId: "p1-a-300", parentConversationId: "p1", parentCallId: "call-a", createdAt: 300 }),
      );
      await setup.subagents.create(
        makeLink({ childConversationId: "p1-a-100", parentConversationId: "p1", parentCallId: "call-a", createdAt: 100 }),
      );
      await setup.subagents.create(
        makeLink({ childConversationId: "p1-a-200", parentConversationId: "p1", parentCallId: "call-a", createdAt: 200 }),
      );
      await setup.subagents.create(
        makeLink({ childConversationId: "p1-b-50", parentConversationId: "p1", parentCallId: "call-b", createdAt: 50 }),
      );
      await setup.subagents.create(
        makeLink({ childConversationId: "p2-a-10", parentConversationId: "p2", parentCallId: "call-a", createdAt: 10 }),
      );

      const got = await setup.subagents.getByParentCall("p1", "call-a");
      assert.equal(
        got.map((link) => link.childConversationId),
        ["p1-a-100", "p1-a-200", "p1-a-300"],
      );
      assert.equal(await setup.subagents.getByParentCall("p1", "missing-call"), []);
    },
  },
  {
    name: "listByParent 仅返回直接子会话并按 createdAt 升序",
    async run(setup) {
      await setup.subagents.create(
        makeLink({ childConversationId: "direct-300", parentConversationId: "p1", rootConversationId: "p1", status: "completed", createdAt: 300 }),
      );
      await setup.subagents.create(
        makeLink({ childConversationId: "direct-100", parentConversationId: "p1", rootConversationId: "p1", status: "running", createdAt: 100 }),
      );
      await setup.subagents.create(
        makeLink({ childConversationId: "direct-200", parentConversationId: "p1", rootConversationId: "p1", status: "failed", createdAt: 200 }),
      );
      await setup.subagents.create(
        makeLink({ childConversationId: "grandchild", parentConversationId: "direct-100", rootConversationId: "p1", depth: 2, createdAt: 50 }),
      );
      await setup.subagents.create(
        makeLink({ childConversationId: "other-parent-child", parentConversationId: "p2", rootConversationId: "p2", createdAt: 10 }),
      );

      const got = await setup.subagents.listByParent("p1");
      assert.equal(
        got.map((link) => link.childConversationId),
        ["direct-100", "direct-200", "direct-300"],
      );
      assert.equal(await setup.subagents.listByParent("missing-parent"), []);
    },
  },
  {
    name: "listActiveByParent 仅含 running | awaiting-human | awaiting-parent 并按 createdAt 升序",
    async run(setup) {
      const entries: ReadonlyArray<{ id: string; status: SubagentStatus; createdAt: number }> = [
        { id: "s-awaiting-parent", status: "awaiting-parent", createdAt: 500 },
        { id: "s-completed", status: "completed", createdAt: 100 },
        { id: "s-running", status: "running", createdAt: 300 },
        { id: "s-failed", status: "failed", createdAt: 200 },
        { id: "s-awaiting-human", status: "awaiting-human", createdAt: 400 },
        { id: "s-aborted", status: "aborted", createdAt: 600 },
      ];
      for (const entry of entries) {
        await setup.subagents.create(
          makeLink({
            childConversationId: entry.id,
            parentConversationId: "p1",
            rootConversationId: "p1",
            status: entry.status,
            createdAt: entry.createdAt,
          }),
        );
      }

      const active = await setup.subagents.listActiveByParent("p1");
      assert.equal(
        active.map((link) => link.childConversationId),
        ["s-running", "s-awaiting-human", "s-awaiting-parent"],
      );

      await setup.subagents.updateStatus("s-running", { status: "completed" });
      await setup.subagents.updateStatus("s-awaiting-human", { status: "failed" });
      await setup.subagents.updateStatus("s-awaiting-parent", { status: "aborted" });
      assert.equal(await setup.subagents.listActiveByParent("p1"), []);
    },
  },
  {
    name: "countActiveByRoot 整树跨多层 depth 计总且不同 rootConversationId 互不串扰",
    async run(setup) {
      const rows: ReadonlyArray<{ id: string; parent: string; root: string; depth: number; status: SubagentStatus }> = [
        { id: "a-1", parent: "root-a", root: "root-a", depth: 1, status: "running" },
        { id: "a-2", parent: "root-a", root: "root-a", depth: 1, status: "completed" },
        { id: "a-3", parent: "a-1", root: "root-a", depth: 2, status: "awaiting-human" },
        { id: "a-4", parent: "a-3", root: "root-a", depth: 3, status: "awaiting-parent" },
        { id: "a-5", parent: "a-3", root: "root-a", depth: 3, status: "failed" },
        { id: "a-6", parent: "a-1", root: "root-a", depth: 2, status: "aborted" },
        { id: "b-1", parent: "root-b", root: "root-b", depth: 1, status: "running" },
        { id: "b-2", parent: "b-1", root: "root-b", depth: 2, status: "awaiting-human" },
      ];
      for (const row of rows) {
        await setup.subagents.create(
          makeLink({
            childConversationId: row.id,
            parentConversationId: row.parent,
            rootConversationId: row.root,
            depth: row.depth,
            status: row.status,
          }),
        );
      }

      assert.same(await setup.subagents.countActiveByRoot("root-a"), 3);
      assert.same(await setup.subagents.countActiveByRoot("root-b"), 2);
      assert.same(await setup.subagents.countActiveByRoot("root-missing"), 0);

      assert.same(await setup.subagents.updateStatus("a-4", { status: "completed" }), true);
      assert.same(await setup.subagents.countActiveByRoot("root-a"), 2);
      assert.same(await setup.subagents.countActiveByRoot("root-b"), 2);
    },
  },
  {
    name: "deleteByParent 仅删直接 parentConversationId 行且幂等",
    async run(setup) {
      await setup.subagents.create(
        makeLink({ childConversationId: "d1", parentConversationId: "p1", rootConversationId: "p1", depth: 1 }),
      );
      await setup.subagents.create(
        makeLink({ childConversationId: "d2", parentConversationId: "p1", rootConversationId: "p1", depth: 1 }),
      );
      await setup.subagents.create(
        makeLink({ childConversationId: "grand", parentConversationId: "d1", rootConversationId: "p1", depth: 2 }),
      );
      await setup.subagents.create(
        makeLink({ childConversationId: "other", parentConversationId: "p2", rootConversationId: "p2", depth: 1 }),
      );

      await setup.subagents.deleteByParent("p1");
      assert.equal(await setup.subagents.listByParent("p1"), []);
      assert.isUndefined(await setup.subagents.get("d1"));
      assert.isUndefined(await setup.subagents.get("d2"));
      assert.defined(await setup.subagents.get("grand"), "不得级联删除孙子会话");
      assert.defined(await setup.subagents.get("other"), "不得影响其他父会话");
      assert.same(await setup.subagents.countActiveByRoot("p1"), 1);

      await assert.resolves(() => setup.subagents.deleteByParent("p1"));
      await assert.resolves(() => setup.subagents.deleteByParent("never-existed"));
      assert.defined(await setup.subagents.get("grand"));
      assert.defined(await setup.subagents.get("other"));
    },
  },
  {
    name: "大小写敏感 ID（AbC vs abc）互不混淆",
    async run(setup) {
      await setup.subagents.create(
        makeLink({
          childConversationId: "AbC",
          parentConversationId: "PaR",
          rootConversationId: "RoO",
          parentCallId: "CaL",
          agentName: "upper",
        }),
      );
      await setup.subagents.create(
        makeLink({
          childConversationId: "abc",
          parentConversationId: "par",
          rootConversationId: "roo",
          parentCallId: "cal",
          agentName: "lower",
        }),
      );

      assert.same((await setup.subagents.get("AbC"))?.agentName, "upper");
      assert.same((await setup.subagents.get("abc"))?.agentName, "lower");
      assert.equal(
        (await setup.subagents.getByParentCall("PaR", "CaL")).map((l) => l.childConversationId),
        ["AbC"],
      );
      assert.equal(
        (await setup.subagents.getByParentCall("par", "cal")).map((l) => l.childConversationId),
        ["abc"],
      );
      assert.equal(
        (await setup.subagents.listByParent("PaR")).map((l) => l.childConversationId),
        ["AbC"],
      );
      assert.equal(
        (await setup.subagents.listByParent("par")).map((l) => l.childConversationId),
        ["abc"],
      );
      assert.equal(
        (await setup.subagents.getMany(["AbC"])).map((l) => l.childConversationId),
        ["AbC"],
      );
      assert.same(await setup.subagents.countActiveByRoot("RoO"), 1);
      assert.same(await setup.subagents.countActiveByRoot("roo"), 1);

      assert.same(await setup.subagents.updateStatus("AbC", { status: "completed" }), true);
      assert.same((await setup.subagents.get("abc"))?.status, "running");

      await setup.subagents.deleteByParent("PaR");
      assert.isUndefined(await setup.subagents.get("AbC"));
      assert.defined(await setup.subagents.get("abc"));
    },
  },
  {
    name: "原地修改入参或返回值（escalation.options / usage）不污染 store 内部状态",
    async run(setup) {
      const options = ["a", "b"];
      const escalation: SubagentEscalation = { childCallId: "ask-1", question: "选一项", options, requestedAt: 100 };
      const usage = { inputTokens: 10, outputTokens: 20, totalTokens: 30, cachedInputTokens: 5 };
      const input = makeLink({ escalation, usage });

      await setup.subagents.create(input);
      // 写入后立即原地篡改入参
      options.push("from-input");
      escalation.question = "input-mutated";
      usage.totalTokens = 999;

      const got = await setup.subagents.get("child-1");
      assert.defined(got);
      assert.equal(got.escalation, { childCallId: "ask-1", question: "选一项", options: ["a", "b"], requestedAt: 100 });
      assert.equal(got.usage, { inputTokens: 10, outputTokens: 20, totalTokens: 30, cachedInputTokens: 5 });

      // 原地篡改 get() 返回对象
      got.escalation?.options?.push("from-get");
      if (got.escalation !== undefined) {
        got.escalation.question = "get-mutated";
      }
      if (got.usage !== undefined) {
        got.usage.inputTokens = 777;
      }

      // 原地篡改各列表查询返回对象
      const fromMany = await setup.subagents.getMany(["child-1"]);
      fromMany[0]?.escalation?.options?.push("from-many");
      const fromCall = await setup.subagents.getByParentCall("parent-1", "call-1");
      fromCall[0]?.escalation?.options?.push("from-call");
      const fromList = await setup.subagents.listByParent("parent-1");
      fromList[0]?.escalation?.options?.push("from-list");
      const fromActive = await setup.subagents.listActiveByParent("parent-1");
      fromActive[0]?.escalation?.options?.push("from-active");

      const fresh = await setup.subagents.get("child-1");
      assert.defined(fresh);
      assert.equal(fresh.escalation, { childCallId: "ask-1", question: "选一项", options: ["a", "b"], requestedAt: 100 });
      assert.equal(fresh.usage, { inputTokens: 10, outputTokens: 20, totalTokens: 30, cachedInputTokens: 5 });

      // updateStatus 写入后原地篡改 patch 内部嵌套对象
      const nextOptions = ["x"];
      const nextEscalation: SubagentEscalation = {
        childCallId: "ask-2",
        question: "新问题",
        options: nextOptions,
        requestedAt: 200,
      };
      const nextUsage = { inputTokens: 1, outputTokens: 2, totalTokens: 3, cachedInputTokens: 0 };
      assert.same(
        await setup.subagents.updateStatus("child-1", { escalation: nextEscalation, usage: nextUsage }),
        true,
      );
      nextOptions.push("from-patch");
      nextEscalation.question = "patch-mutated";
      nextUsage.outputTokens = 888;

      const afterPatch = await setup.subagents.get("child-1");
      assert.defined(afterPatch);
      assert.equal(afterPatch.escalation, { childCallId: "ask-2", question: "新问题", options: ["x"], requestedAt: 200 });
      assert.equal(afterPatch.usage, { inputTokens: 1, outputTokens: 2, totalTokens: 3, cachedInputTokens: 0 });
    },
  },
];
