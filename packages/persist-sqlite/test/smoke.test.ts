/**
 * 薄壳的冒烟测：**它只做一件事——把驱动包成 Kysely 转交给核心**，所以这里只验
 * 「转交对了没」，不重复跑一致性套件（那是 `@runko/persist-kysely` 的活，同一份
 * 实现跑两遍没有信息量）。
 *
 * SQLite 这一档零外部依赖，所以顺便把整套一致性用例也跑一遍——白捡的覆盖。
 */
import type { ConformanceCase, SubagentLinkConformanceSetup } from "@runko/conformance";
import { persistenceCases, subagentLinkCases } from "@runko/conformance";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";

import { sqlitePersistence, migrate } from "../src/index.js";

/**
 * 把一致性用例接进 vitest。**套件本身不依赖任何测试框架**（它只导出 `{ name, run }`），
 * 这十几行就是「接上去」的全部成本——换 jest / node:test 也是同样的形状。
 */
function runCases<S extends { cleanup?: () => Promise<void> | void }>(
  title: string,
  cases: readonly ConformanceCase<S>[],
  makeSetup: () => Promise<S> | S,
): void {
  describe(title, () => {
    for (const testCase of cases) {
      it(testCase.name, async () => {
        const setup = await makeSetup();
        try {
          await testCase.run(setup);
        } finally {
          await setup.cleanup?.();
        }
      });
    }
  });
}

runCases("persist-sqlite", persistenceCases, async () => {
  const db = new Database(":memory:");
  await migrate(db);
  return {
    persistence: sqlitePersistence(db),
    cleanup: () => {
      db.close();
    },
  };
});

runCases<SubagentLinkConformanceSetup>("persist-sqlite · 子代理关联", subagentLinkCases, async () => {
  const db = new Database(":memory:");
  await migrate(db);
  const { subagents } = sqlitePersistence(db);
  if (subagents === undefined) {
    db.close();
    throw new Error("sqlitePersistence 应当带子代理关联记录");
  }
  return {
    subagents,
    cleanup: () => {
      db.close();
    },
  };
});

describe("persist-sqlite", () => {
  it("migrate 幂等——连续调用两次不报错且保留已有数据", async () => {
    const db = new Database(":memory:");
    await migrate(db);
    await migrate(db);
    const persistence = sqlitePersistence(db);
    expect(await persistence.ledger.maxSeq("c1")).toBe(0);
    if (persistence.subagents === undefined) {
      db.close();
      throw new Error("sqlitePersistence 应当带子代理关联记录");
    }
    await persistence.subagents.create({
      childConversationId: "child-1",
      parentConversationId: "parent-1",
      rootConversationId: "root-1",
      parentCallId: "call-1",
      agentName: "worker",
      depth: 1,
      status: "running",
      createdAt: 1000,
    });
    await migrate(db);
    expect(await persistence.subagents.get("child-1")).toEqual({
      childConversationId: "child-1",
      parentConversationId: "parent-1",
      rootConversationId: "root-1",
      parentCallId: "call-1",
      agentName: "worker",
      depth: 1,
      status: "running",
      createdAt: 1000,
    });
    db.close();
  });
});
